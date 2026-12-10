/**
 * Pruebas unitarias del orquestador de `CheckQueueDrained` (modos `VIDEO_RESULT` y
 * `BATCH_CHECK`) sobre el servicio real con un repositorio en memoria. Complementan
 * `service.test.ts`, que cubre el servicio de forma aislada.
 */
import { describe, expect, it, vi } from "vitest";

import type {
  BatchMeta,
  BatchStateRepository,
  StatusCounts,
} from "../../shared/batch-state-repository.ts";
import { createLogger } from "../../shared/logger.ts";
import type { BatchStatus, VideoStatus } from "../../shared/statuses.ts";
import {
  parseCheckInput,
  type BatchCheckInput,
  type VideoResultCheckInput,
} from "./check-input.ts";
import { checkQueueDrained } from "./orchestrator.ts";
import { CheckQueueDrainedService, type CompletionNotifier, type QueueDepth } from "./service.ts";

const BATCH_ID = "batch-1";
const QUEUE_URL = "https://sqs.example/queue";
const START = "2025-01-01T00:00:00.000Z";
const LAST_ACTIVITY = "2025-01-01T01:00:00.000Z";
const MAX_RECHECKS = 6;
const QUIET_SECONDS = 600;
const EMPTY_QUEUE: QueueDepth = { visible: 0, inFlight: 0, delayed: 0 };
const job = (n: number): string => `sum-${n.toString(16).padStart(32, "0")}`;

class FakeRepository implements BatchStateRepository {
  status: BatchStatus = "OPEN";
  readonly videos = new Map<string, VideoStatus>();

  constructor(initial: VideoStatus[] = []) {
    initial.forEach((status, index) => this.videos.set(job(index), status));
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
    return Promise.resolve([...this.videos.values()].filter((s) => s === "PENDING").length);
  }
  finalizeVideo(_batch: string, jobName: string, outcome: "SUCCEEDED" | "FAILED") {
    const current = this.videos.get(jobName);
    // Misma regla que el repositorio real: PENDING a final y FAILED a SUCCEEDED.
    const allowed = current === "PENDING" || (current === "FAILED" && outcome === "SUCCEEDED");
    if (!allowed) return Promise.resolve("already-final" as const);
    this.videos.set(jobName, outcome);
    return Promise.resolve("applied" as const);
  }
  countByStatus(): Promise<StatusCounts> {
    const counts = { PENDING: 0, SUCCEEDED: 0, FAILED: 0, SKIPPED: 0, REJECTED: 0 };
    for (const status of this.videos.values()) counts[status] += 1;
    return Promise.resolve(counts);
  }
  getBatch(batchId: string): Promise<BatchMeta> {
    return Promise.resolve({
      batchId,
      status: this.status,
      createdAt: START,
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

interface BuildOptions {
  readonly elapsed?: number;
  readonly depth?: QueueDepth;
  readonly notifier?: CompletionNotifier;
}

function build(repository: FakeRepository, options: BuildOptions = {}) {
  const publish = vi.fn<CompletionNotifier["publish"]>().mockResolvedValue(undefined);
  const scheduleCheck = vi.fn().mockResolvedValue(undefined);
  const logger = createLogger("test", () => undefined);
  const service = new CheckQueueDrainedService({
    repository,
    queue: { getDepth: () => Promise.resolve(options.depth ?? EMPTY_QUEUE) },
    notifier: options.notifier ?? { publish },
    scheduler: { scheduleCheck },
    logger,
    quietPeriodSeconds: QUIET_SECONDS,
    now: () => new Date(Date.parse(LAST_ACTIVITY) + (options.elapsed ?? 600) * 1000),
  });
  const emit = vi.fn();
  const run = (input: VideoResultCheckInput | BatchCheckInput) =>
    checkQueueDrained(input, { service, metrics: { emit }, logger, maxRechecks: MAX_RECHECKS });
  return { run, publish, scheduleCheck, emit };
}

const videoResult = (overrides: Partial<VideoResultCheckInput> = {}): VideoResultCheckInput => ({
  mode: "VIDEO_RESULT",
  batchId: BATCH_ID,
  jobName: job(0),
  outcome: "SUCCEEDED",
  queueUrl: QUEUE_URL,
  recheckCount: 0,
  ...overrides,
});

const batchCheck = (checkCount = 0): BatchCheckInput => ({
  mode: "BATCH_CHECK",
  batchId: BATCH_ID,
  checkCount,
  queueUrl: QUEUE_URL,
});

describe("checkQueueDrained quiet-period boundaries (Req 7.3, 7.4)", () => {
  it("does not close at 599 s and asks for a recheck after the quiet period", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const { run, publish } = build(repository, { elapsed: 599 });
    const output = await run(videoResult());
    expect(output).toMatchObject({
      isBatchComplete: false,
      notificationSent: false,
      recheckAfterSeconds: QUIET_SECONDS,
    });
    expect(repository.status).toBe("OPEN");
    expect(publish).not.toHaveBeenCalled();
  });

  it("closes at 600 s and publishes once", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const { run, publish } = build(repository, { elapsed: 600 });
    const output = await run(videoResult());
    expect(output).toMatchObject({
      isBatchComplete: true,
      notificationSent: true,
      recheckAfterSeconds: 0,
    });
    expect(repository.status).toBe("CLOSED");
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("checkQueueDrained single close and failure handling (Req 7.7, 9.5)", () => {
  it("publishes once when two simulated concurrent invocations race", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { run, publish } = build(repository);
    const outputs = await Promise.all([run(batchCheck()), run(batchCheck())]);
    expect(outputs.filter((o) => o.notificationSent)).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("reopens the batch and propagates the error when Publish fails", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const failure = new Error("sns down");
    const { run } = build(repository, { notifier: { publish: () => Promise.reject(failure) } });
    await expect(run(videoResult())).rejects.toBe(failure);
    expect(repository.status).toBe("OPEN");
    // El resultado del video queda registrado para que el reintento solo cierre.
    expect(repository.videos.get(job(0))).toBe("SUCCEEDED");
  });

  it("closes and notifies on retry after a failed Publish", async () => {
    const repository = new FakeRepository(["PENDING"]);
    let fail = true;
    const publish = vi.fn<CompletionNotifier["publish"]>().mockImplementation(() => {
      if (fail) return Promise.reject(new Error("sns down"));
      return Promise.resolve();
    });
    const { run } = build(repository, { notifier: { publish } });
    await expect(run(videoResult())).rejects.toThrow("sns down");
    fail = false;
    const output = await run(videoResult());
    expect(output.notificationSent).toBe(true);
    expect(repository.status).toBe("CLOSED");
  });
});

describe("checkQueueDrained BATCH_CHECK closing (Req 9.3, 9.4)", () => {
  it.each<VideoStatus>(["SKIPPED", "REJECTED"])(
    "closes and notifies a batch made only of %s videos",
    async (status) => {
      const repository = new FakeRepository([status, status]);
      const { run, publish } = build(repository);
      const output = await run(batchCheck());
      expect(output).toMatchObject({ isBatchComplete: true, notificationSent: true });
      expect(repository.status).toBe("CLOSED");
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]?.[0].body).toContain("Videos en total: 2");
    },
  );

  it("takes no action on a CLOSED batch", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    repository.status = "CLOSED";
    const { run, publish, scheduleCheck, emit } = build(repository);
    const output = await run(batchCheck());
    expect(output).toMatchObject({ notificationSent: false, recheckAfterSeconds: 0 });
    expect(publish).not.toHaveBeenCalled();
    expect(scheduleCheck).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("sends no second email for a duplicate VIDEO_RESULT delivery", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const { run, publish } = build(repository);
    const first = await run(videoResult());
    const second = await run(videoResult());
    expect(first.notificationSent).toBe(true);
    expect(second.notificationSent).toBe(false);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("checkQueueDrained FAILED to SUCCEEDED retry from the DLQ", () => {
  it("updates the video on a CLOSED batch without reopening it or sending another email", async () => {
    const repository = new FakeRepository(["FAILED"]);
    repository.status = "CLOSED";
    const { run, publish } = build(repository);

    const output = await run(videoResult());

    expect(repository.videos.get(job(0))).toBe("SUCCEEDED");
    expect(repository.status).toBe("CLOSED");
    expect(output.notificationSent).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  it("counts the retried video as SUCCEEDED when the batch is still OPEN", async () => {
    const repository = new FakeRepository(["FAILED", "SUCCEEDED"]);
    const { run, publish } = build(repository, { elapsed: 599 });

    await run(videoResult());

    expect(await repository.countByStatus()).toMatchObject({ SUCCEEDED: 2, FAILED: 0 });
    expect(publish).not.toHaveBeenCalled();
    const closing = build(repository);
    const output = await closing.run(batchCheck());
    expect(output.notificationSent).toBe(true);
    expect(closing.publish).toHaveBeenCalledTimes(1);
  });

  it("keeps SUCCEEDED when a late FAILED result arrives", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { run } = build(repository, { elapsed: 599 });

    await run(videoResult({ outcome: "FAILED", errorName: "Late" }));

    expect(repository.videos.get(job(0))).toBe("SUCCEEDED");
  });
});

describe("checkQueueDrained BATCH_CHECK rescheduling (Req 8.4, 8.5, 8.6, 8.7)", () => {
  it("does not reschedule nor close when a video is PENDING", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const { run, publish, scheduleCheck } = build(repository);
    const output = await run(batchCheck());
    expect(output).toMatchObject({ isBatchComplete: false, notificationSent: false });
    expect(scheduleCheck).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(repository.status).toBe("OPEN");
  });

  it("does not reschedule when the queue still has messages", async () => {
    const { run, scheduleCheck } = build(new FakeRepository(["SUCCEEDED"]), {
      depth: { visible: 0, inFlight: 1, delayed: 0 },
    });
    await run(batchCheck());
    expect(scheduleCheck).not.toHaveBeenCalled();
  });

  it("reschedules the next check when the quiet period is not met", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { run, scheduleCheck, publish } = build(repository, { elapsed: 599 });
    const output = await run(batchCheck(2));
    expect(output.notificationSent).toBe(false);
    expect(scheduleCheck).toHaveBeenCalledExactlyOnceWith(
      BATCH_ID,
      3,
      new Date(Date.parse(LAST_ACTIVITY) + QUIET_SECONDS * 1000),
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it("still reschedules on the last allowed check (checkCount = max - 1)", async () => {
    const { run, scheduleCheck, emit } = build(new FakeRepository(["SUCCEEDED"]), {
      elapsed: 599,
    });
    await run(batchCheck(MAX_RECHECKS - 1));
    expect(scheduleCheck).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalledWith("BatchCheckExhausted");
  });

  it("emits BatchCheckExhausted and stops at the limit for BATCH_CHECK", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { run, scheduleCheck, emit } = build(repository, { elapsed: 599 });
    const output = await run(batchCheck(MAX_RECHECKS));
    expect(output).toMatchObject({ notificationSent: false, recheckAfterSeconds: 0 });
    expect(scheduleCheck).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith("BatchCheckExhausted");
    expect(repository.status).toBe("OPEN");
  });

  it("emits BatchCheckExhausted and returns no recheck at the limit for VIDEO_RESULT", async () => {
    const { run, emit } = build(new FakeRepository(["PENDING"]), { elapsed: 599 });
    const output = await run(videoResult({ recheckCount: MAX_RECHECKS }));
    expect(output.recheckAfterSeconds).toBe(0);
    expect(emit).toHaveBeenCalledWith("BatchCheckExhausted");
  });

  it("emits the PendingWork metric with the total pending amount", async () => {
    const { run, emit } = build(new FakeRepository(["PENDING", "SUCCEEDED"]), {
      depth: { visible: 2, inFlight: 1, delayed: 3 },
    });
    await run(batchCheck());
    expect(emit).toHaveBeenCalledWith("PendingWork", 7);
  });
});

describe("completion message content (Req 12.4)", () => {
  it("contains only the batch id, counts and timestamps", async () => {
    const repository = new FakeRepository(["SUCCEEDED", "FAILED", "SKIPPED", "REJECTED"]);
    const { run, publish } = build(repository);
    await run(batchCheck());
    const { subject, body } = publish.mock.calls[0]![0];
    const text = `${subject}\n${body}`;
    expect(text).toContain(BATCH_ID);
    expect(text).not.toContain(QUEUE_URL);
    expect(text).not.toMatch(/sum-[0-9a-f]{32}/);
    expect(text).not.toMatch(/\.mp4|source\/|s3:\/\/|arn:aws/i);
  });
});

describe("parseCheckInput", () => {
  const valid = { mode: "BATCH_CHECK", batchId: BATCH_ID, checkCount: 0, queueUrl: QUEUE_URL };

  it("accepts a valid BATCH_CHECK event", () => {
    expect(parseCheckInput(valid, MAX_RECHECKS)).toEqual(valid);
  });

  it.each([
    ["non-object", "text"],
    ["unknown mode", { ...valid, mode: "OTHER" }],
    ["checkCount above max", { ...valid, checkCount: MAX_RECHECKS + 1 }],
    ["negative checkCount", { ...valid, checkCount: -1 }],
    ["non-https queueUrl", { ...valid, queueUrl: "http://sqs.example/q" }],
    ["bad batchId", { ...valid, batchId: "../x" }],
    ["bad outcome", { ...videoResult(), outcome: "OK" }],
    ["bad jobName", { ...videoResult(), jobName: "job-1" }],
  ])("rejects %s without echoing input", (_name, event) => {
    expect(() => parseCheckInput(event, MAX_RECHECKS)).toThrow(/invalid|object/i);
  });
});
