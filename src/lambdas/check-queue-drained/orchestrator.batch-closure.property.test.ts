/**
 * Property 17: Todo lote termina con correo.
 *
 * Un lote con al menos un ítem, todos `SKIPPED` o `REJECTED` (sin ejecuciones de Step
 * Functions ni resultados `VIDEO_RESULT`), recibe exactamente un correo de finalización
 * siguiendo solo la cadena de `BATCH_CHECK`, en a lo sumo `maxRechecks + 1` verificaciones.
 * El reloj falso salta a la hora de cada schedule creado por el orquestador.
 *
 * **Validates: Requirements 8.1, 8.6, 9.1**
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
import { checkQueueDrained } from "./orchestrator.ts";
import { CheckQueueDrainedService, type CompletionNotifier } from "./service.ts";

const BATCH_ID = "batch-1";
const QUEUE_URL = "https://sqs.example/queue";
const LAST_ACTIVITY = "2025-01-01T01:00:00.000Z";
const LAST_ACTIVITY_MS = Date.parse(LAST_ACTIVITY);
const MS_PER_SECOND = 1000;
const NUM_RUNS = 200;

type TerminalWithoutExecution = Extract<VideoStatus, "SKIPPED" | "REJECTED">;

/** Repositorio en memoria con un lote cuyos videos nunca pasan por Step Functions. */
class InMemoryRepository implements BatchStateRepository {
  status: BatchStatus = "OPEN";

  private readonly videoStatuses: readonly TerminalWithoutExecution[];
  constructor(videoStatuses: readonly TerminalWithoutExecution[]) {
    this.videoStatuses = videoStatuses;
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
  countPending(): Promise<number> {
    return Promise.resolve(0);
  }
  finalizeVideo(): Promise<FinalizeResult> {
    return Promise.resolve("already-final");
  }
  countByStatus(): Promise<StatusCounts> {
    const skipped = this.videoStatuses.filter((status) => status === "SKIPPED").length;
    return Promise.resolve({
      PENDING: 0,
      SUCCEEDED: 0,
      FAILED: 0,
      SKIPPED: skipped,
      REJECTED: this.videoStatuses.length - skipped,
    });
  }
  getBatch(batchId: string): Promise<BatchMeta> {
    return Promise.resolve({
      batchId,
      status: this.status,
      createdAt: "2025-01-01T00:00:00.000Z",
      lastActivityAt: LAST_ACTIVITY,
    });
  }
  closeBatch(): Promise<boolean> {
    if (this.status !== "OPEN") return Promise.resolve(false);
    this.status = "CLOSED";
    return Promise.resolve(true);
  }
  reopenBatch(): Promise<boolean> {
    if (this.status !== "CLOSED") return Promise.resolve(false);
    this.status = "OPEN";
    return Promise.resolve(true);
  }
}

interface Scenario {
  readonly videoStatuses: readonly TerminalWithoutExecution[];
  readonly quietPeriodSeconds: number;
  readonly maxRechecks: number;
  /** Segundos transcurridos desde la última actividad en el primer `BATCH_CHECK`. */
  readonly firstCheckOffsetSeconds: number;
}

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  videoStatuses: fc.array(fc.constantFrom<TerminalWithoutExecution>("SKIPPED", "REJECTED"), {
    minLength: 1,
    maxLength: 10,
  }),
  quietPeriodSeconds: fc.integer({ min: 60, max: 3600 }),
  maxRechecks: fc.integer({ min: 1, max: 10 }),
  firstCheckOffsetSeconds: fc.integer({ min: 0, max: 7200 }),
});

/** Ejecuta la cadena de `BATCH_CHECK` hasta que no quede ninguno programado. */
async function runCheckChain(scenario: Scenario) {
  const repository = new InMemoryRepository(scenario.videoStatuses);
  const scheduled = new Map<number, Date>();
  let nowMs = LAST_ACTIVITY_MS + scenario.firstCheckOffsetSeconds * MS_PER_SECOND;
  let publishCount = 0;
  const notifier: CompletionNotifier = {
    publish: () => {
      publishCount += 1;
      return Promise.resolve();
    },
  };
  const logger = createLogger("test", () => undefined);
  const service = new CheckQueueDrainedService({
    repository,
    queue: { getDepth: () => Promise.resolve({ visible: 0, inFlight: 0, delayed: 0 }) },
    notifier,
    scheduler: {
      scheduleCheck: (_batchId, checkCount, runAt) => {
        // Nombre determinista por (batchId, checkCount): el primero gana.
        if (!scheduled.has(checkCount)) scheduled.set(checkCount, runAt);
        return Promise.resolve();
      },
    },
    logger,
    quietPeriodSeconds: scenario.quietPeriodSeconds,
    now: () => new Date(nowMs),
  });
  const deps = {
    service,
    metrics: { emit: () => undefined },
    logger,
    maxRechecks: scenario.maxRechecks,
  };

  let checkCount = 0;
  let checksRun = 0;
  let nextRunAt: Date | undefined = new Date(nowMs);
  while (nextRunAt !== undefined) {
    nowMs = Math.max(nowMs, nextRunAt.getTime());
    checksRun += 1;
    await checkQueueDrained(
      { mode: "BATCH_CHECK", batchId: BATCH_ID, checkCount, queueUrl: QUEUE_URL },
      deps,
    );
    checkCount += 1;
    nextRunAt = scheduled.get(checkCount);
    // Salvaguarda ante un bucle infinito si el orquestador reprogramara sin límite.
    if (checksRun > scenario.maxRechecks + 2) break;
  }
  return { repository, checksRun, publishCount, finalNowMs: nowMs };
}

describe("Property 17: todo lote termina con correo", () => {
  it("closes SKIPPED/REJECTED-only batches with exactly one publish within maxRechecks + 1 checks", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArbitrary, async (scenario) => {
        const { repository, checksRun, publishCount, finalNowMs } = await runCheckChain(scenario);

        expect(publishCount).toBe(1);
        expect(repository.status).toBe("CLOSED");
        expect(checksRun).toBeLessThanOrEqual(scenario.maxRechecks + 1);
        // El cierre ocurre en cuanto vence el reposo: nunca después de ese instante ni del primer check.
        const quietDeadlineMs = LAST_ACTIVITY_MS + scenario.quietPeriodSeconds * MS_PER_SECOND;
        const firstCheckMs = LAST_ACTIVITY_MS + scenario.firstCheckOffsetSeconds * MS_PER_SECOND;
        expect(finalNowMs).toBeLessThanOrEqual(Math.max(firstCheckMs, quietDeadlineMs));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
