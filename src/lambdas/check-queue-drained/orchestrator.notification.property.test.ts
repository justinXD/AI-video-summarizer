/**
 * Property 13: Notificación de finalización única.
 *
 * Con secuencias aleatorias e intercaladas de invocaciones `VIDEO_RESULT` y
 * `BATCH_CHECK`, con duplicados y ejecución concurrente, el orquestador publica a lo
 * sumo un mensaje de finalización por lote.
 *
 * **Validates: Requirements 9.1, 9.4**
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  BatchMeta,
  BatchStateRepository,
  FinalizeResult,
  StatusCounts,
} from "../../shared/batch-state-repository.ts";
import { createLogger } from "../../shared/logger.ts";
import type { BatchStatus, VideoStatus } from "../../shared/statuses.ts";
import type { CheckInput, CheckOutput } from "./check-input.ts";
import { checkQueueDrained } from "./orchestrator.ts";
import { CheckQueueDrainedService, type CompletionNotifier, type QueueDepth } from "./service.ts";

const BATCH_ID = "batch-1";
const QUEUE_URL = "https://sqs.example/queue";
const LAST_ACTIVITY = "2025-01-01T01:00:00.000Z";
const MAX_RECHECKS = 6;
const QUIET_PERIOD_SECONDS = 600;
const NUM_RUNS = 200;

const jobName = (index: number): string => `sum-${index.toString(16).padStart(32, "0")}`;

/** Repositorio en memoria; cada operación cede el turno para intercalar invocaciones concurrentes. */
class InMemoryRepository implements BatchStateRepository {
  status: BatchStatus = "OPEN";
  readonly videos = new Map<string, VideoStatus>();

  constructor(initial: readonly VideoStatus[]) {
    initial.forEach((status, index) => this.videos.set(jobName(index), status));
  }

  openOrGetBatch(): Promise<string> {
    return Promise.resolve(BATCH_ID);
  }
  registerVideo(): Promise<void> {
    return Promise.resolve();
  }
  touchActivity(): Promise<void> {
    return Promise.resolve();
  }
  async countPending(): Promise<number> {
    await Promise.resolve();
    return [...this.videos.values()].filter((status) => status === "PENDING").length;
  }
  async finalizeVideo(
    _batchId: string,
    job: string,
    outcome: "SUCCEEDED" | "FAILED",
  ): Promise<FinalizeResult> {
    await Promise.resolve();
    const current = this.videos.get(job);
    // Misma regla que el repositorio real: PENDING a final y FAILED a SUCCEEDED.
    const allowed = current === "PENDING" || (current === "FAILED" && outcome === "SUCCEEDED");
    if (!allowed) return "already-final";
    this.videos.set(job, outcome);
    return "applied";
  }
  async countByStatus(): Promise<StatusCounts> {
    await Promise.resolve();
    const counts = { PENDING: 0, SUCCEEDED: 0, FAILED: 0, SKIPPED: 0, REJECTED: 0 };
    for (const status of this.videos.values()) counts[status] += 1;
    return counts;
  }
  async getBatch(batchId: string): Promise<BatchMeta> {
    await Promise.resolve();
    return {
      batchId,
      status: this.status,
      createdAt: "2025-01-01T00:00:00.000Z",
      lastActivityAt: LAST_ACTIVITY,
    };
  }
  async closeBatch(): Promise<boolean> {
    await Promise.resolve();
    // Comprobación y escritura sin cesión intermedia: equivale a la condición atómica de DynamoDB.
    if (this.status !== "OPEN") return false;
    this.status = "CLOSED";
    return true;
  }
  async reopenBatch(): Promise<boolean> {
    await Promise.resolve();
    if (this.status !== "CLOSED") return false;
    this.status = "OPEN";
    return true;
  }
}

/** Una oleada: el entorno cambia y luego varias invocaciones corren concurrentemente. */
interface Wave {
  readonly elapsedSeconds: number;
  readonly depth: QueueDepth;
  readonly calls: readonly CallSpec[];
}

type CallSpec =
  | { readonly kind: "result"; readonly job: number; readonly outcome: "SUCCEEDED" | "FAILED" }
  | { readonly kind: "check"; readonly checkCount: number };

const depthArbitrary: fc.Arbitrary<QueueDepth> = fc.record({
  visible: fc.constantFrom(0, 0, 0, 1),
  inFlight: fc.constantFrom(0, 0, 0, 1),
  delayed: fc.constantFrom(0, 0, 0, 1),
});

const callArbitrary: fc.Arbitrary<CallSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("result" as const),
    job: fc.nat({ max: 3 }),
    outcome: fc.constantFrom("SUCCEEDED" as const, "FAILED" as const),
  }),
  fc.record({
    kind: fc.constant("check" as const),
    checkCount: fc.nat({ max: MAX_RECHECKS }),
  }),
);

const waveArbitrary: fc.Arbitrary<Wave> = fc.record({
  elapsedSeconds: fc.constantFrom(0, 599, 600, 601, 1200),
  depth: depthArbitrary,
  calls: fc.array(callArbitrary, { minLength: 1, maxLength: 5 }),
});

const initialStatusesArbitrary = fc.array(
  fc.constantFrom<VideoStatus>("PENDING", "PENDING", "SUCCEEDED", "FAILED", "SKIPPED", "REJECTED"),
  { minLength: 1, maxLength: 4 },
);

function toInput(call: CallSpec): CheckInput {
  if (call.kind === "check") {
    return {
      mode: "BATCH_CHECK",
      batchId: BATCH_ID,
      checkCount: call.checkCount,
      queueUrl: QUEUE_URL,
    };
  }
  return {
    mode: "VIDEO_RESULT",
    batchId: BATCH_ID,
    jobName: jobName(call.job),
    outcome: call.outcome,
    queueUrl: QUEUE_URL,
    recheckCount: 0,
  };
}

async function runScenario(initial: readonly VideoStatus[], waves: readonly Wave[]) {
  const repository = new InMemoryRepository(initial);
  let elapsedSeconds = 0;
  let depth: QueueDepth = { visible: 0, inFlight: 0, delayed: 0 };
  let publishCount = 0;
  const notifier: CompletionNotifier = {
    publish: async () => {
      await Promise.resolve();
      publishCount += 1;
    },
  };
  const logger = createLogger("test", () => undefined);
  const service = new CheckQueueDrainedService({
    repository,
    queue: { getDepth: () => Promise.resolve(depth) },
    notifier,
    scheduler: { scheduleCheck: () => Promise.resolve() },
    logger,
    quietPeriodSeconds: QUIET_PERIOD_SECONDS,
    now: () => new Date(Date.parse(LAST_ACTIVITY) + elapsedSeconds * 1000),
  });
  const deps = { service, metrics: { emit: () => undefined }, logger, maxRechecks: MAX_RECHECKS };

  const outputs: CheckOutput[] = [];
  for (const wave of waves) {
    elapsedSeconds = wave.elapsedSeconds;
    depth = wave.depth;
    const results = await Promise.all(
      wave.calls.map((call) => checkQueueDrained(toInput(call), deps)),
    );
    outputs.push(...results);
  }
  return { repository, outputs, publishCount: () => publishCount };
}

describe("Property 13: notificación de finalización única", () => {
  it("publishes at most one completion message per batch", async () => {
    await fc.assert(
      fc.asyncProperty(
        initialStatusesArbitrary,
        fc.array(waveArbitrary, { minLength: 1, maxLength: 8 }),
        async (initial, waves) => {
          const { repository, outputs, publishCount } = await runScenario(initial, waves);
          const notified = outputs.filter((output) => output.notificationSent).length;

          expect(publishCount()).toBeLessThanOrEqual(1);
          expect(notified).toBe(publishCount());
          // Un lote cerrado implica exactamente una publicación (sin reversión en este escenario).
          expect(repository.status === "CLOSED").toBe(publishCount() === 1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("publishes exactly once when the batch drains, even with later duplicates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(waveArbitrary, { minLength: 0, maxLength: 4 }),
        fc.array(callArbitrary, { minLength: 1, maxLength: 6 }),
        async (prefix, tail) => {
          const drained: Wave = {
            elapsedSeconds: 1200,
            depth: { visible: 0, inFlight: 0, delayed: 0 },
            calls: tail,
          };
          const finalWave: Wave = { ...drained, calls: [...tail, ...tail] };
          // Los videos ya están finalizados: solo hay `SUCCEEDED`, así el cierre es alcanzable.
          const { outputs, publishCount } = await runScenario(
            ["SUCCEEDED", "SUCCEEDED"],
            [...prefix, finalWave],
          );
          expect(publishCount()).toBe(1);
          expect(outputs.filter((output) => output.notificationSent)).toHaveLength(1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
