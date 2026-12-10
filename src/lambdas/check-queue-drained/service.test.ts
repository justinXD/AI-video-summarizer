/**
 * Pruebas unitarias del servicio de `CheckQueueDrained` con un repositorio en memoria.
 */
import { describe, expect, it, vi } from "vitest";

import type {
  BatchMeta,
  BatchStateRepository,
  StatusCounts,
} from "../../shared/batch-state-repository.ts";
import { createLogger } from "../../shared/logger.ts";
import type { BatchStatus, VideoStatus } from "../../shared/statuses.ts";
import { buildCompletionReport, formatCompletionMessage } from "./completion-report.ts";
import {
  CheckQueueDrainedService,
  isBatchComplete,
  type CompletionNotifier,
  type QueueDepth,
} from "./service.ts";

const BATCH_ID = "batch-1";
const QUEUE_URL = "https://sqs.example/queue";
const START = "2025-01-01T00:00:00.000Z";
const LAST_ACTIVITY = "2025-01-01T01:00:00.000Z";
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

const EMPTY_QUEUE: QueueDepth = { visible: 0, inFlight: 0, delayed: 0 };
const secondsAfterActivity = (seconds: number) => () =>
  new Date(Date.parse(LAST_ACTIVITY) + seconds * 1000);

function build(
  repository: FakeRepository,
  options: { depth?: QueueDepth; notifier?: CompletionNotifier; elapsed?: number } = {},
) {
  const publish = vi.fn<CompletionNotifier["publish"]>().mockResolvedValue(undefined);
  const notifier = options.notifier ?? { publish };
  const scheduleCheck = vi.fn().mockResolvedValue(undefined);
  const service = new CheckQueueDrainedService({
    repository,
    queue: { getDepth: () => Promise.resolve(options.depth ?? EMPTY_QUEUE) },
    notifier,
    scheduler: { scheduleCheck },
    logger: createLogger("test", () => undefined),
    now: secondsAfterActivity(options.elapsed ?? 600),
  });
  return { service, publish, scheduleCheck };
}

describe("isBatchComplete", () => {
  const base = {
    pending: { videosPending: 0, queueVisible: 0, queueInFlight: 0, queueDelayed: 0 },
    lastActivityAt: LAST_ACTIVITY,
    quietPeriodSeconds: 600,
  };
  const at = (seconds: number) => secondsAfterActivity(seconds)();

  it("does not complete at 599 s and completes at 600 s", () => {
    expect(isBatchComplete({ ...base, now: at(599) })).toBe(false);
    expect(isBatchComplete({ ...base, now: at(600) })).toBe(true);
  });

  it.each([
    ["videosPending", { videosPending: 1 }],
    ["queueVisible", { queueVisible: 1 }],
    ["queueInFlight", { queueInFlight: 1 }],
    ["queueDelayed", { queueDelayed: 1 }],
  ])("is false when %s is not zero", (_name, override) => {
    expect(
      isBatchComplete({ ...base, pending: { ...base.pending, ...override }, now: at(900) }),
    ).toBe(false);
  });
});

describe("CheckQueueDrainedService", () => {
  it("records a result idempotently", async () => {
    const repository = new FakeRepository(["PENDING"]);
    const { service } = build(repository);
    expect(await service.recordResult(BATCH_ID, job(0), "SUCCEEDED")).toBe("applied");
    expect(await service.recordResult(BATCH_ID, job(0), "FAILED")).toBe("already-final");
    expect(repository.videos.get(job(0))).toBe("SUCCEEDED");
  });

  it("allows FAILED to SUCCEEDED but keeps SUCCEEDED and FAILED repeats as already-final", async () => {
    const repository = new FakeRepository(["FAILED", "FAILED", "SUCCEEDED"]);
    const { service } = build(repository);
    expect(await service.recordResult(BATCH_ID, job(0), "SUCCEEDED")).toBe("applied");
    expect(await service.recordResult(BATCH_ID, job(1), "FAILED")).toBe("already-final");
    expect(await service.recordResult(BATCH_ID, job(2), "FAILED")).toBe("already-final");
    expect(repository.videos.get(job(0))).toBe("SUCCEEDED");
    expect(repository.videos.get(job(1))).toBe("FAILED");
    expect(repository.videos.get(job(2))).toBe("SUCCEEDED");
  });

  it("closes and publishes one message with a consistent report", async () => {
    const repository = new FakeRepository(["SUCCEEDED", "FAILED", "SKIPPED", "REJECTED"]);
    const { service, publish } = build(repository);
    const result = await service.checkAndClose(BATCH_ID, QUEUE_URL);
    expect(result.notificationSent).toBe(true);
    expect(repository.status).toBe("CLOSED");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0].body).toContain("Videos en total: 4");
  });

  it("publishes once when two invocations race for the close", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { service, publish } = build(repository);
    const results = await Promise.all([
      service.checkAndClose(BATCH_ID, QUEUE_URL),
      service.checkAndClose(BATCH_ID, QUEUE_URL),
    ]);
    expect(results.filter((r) => r.notificationSent)).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an already closed batch", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    repository.status = "CLOSED";
    const { service, publish } = build(repository);
    const result = await service.checkAndClose(BATCH_ID, QUEUE_URL);
    expect(result).toMatchObject({ notificationSent: false, evaluation: { alreadyClosed: true } });
    expect(publish).not.toHaveBeenCalled();
  });

  it("neither closes nor publishes while the quiet period is not met", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const { service, publish } = build(repository, { elapsed: 599 });
    const result = await service.checkAndClose(BATCH_ID, QUEUE_URL);
    expect(result.notificationSent).toBe(false);
    expect(repository.status).toBe("OPEN");
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not close while videos are PENDING or the queue has messages", async () => {
    const pending = build(new FakeRepository(["PENDING"]));
    expect((await pending.service.checkAndClose(BATCH_ID, QUEUE_URL)).notificationSent).toBe(false);
    const queued = build(new FakeRepository(["SUCCEEDED"]), {
      depth: { visible: 0, inFlight: 0, delayed: 1 },
    });
    expect((await queued.service.checkAndClose(BATCH_ID, QUEUE_URL)).notificationSent).toBe(false);
  });

  it("reopens the batch and propagates the error when Publish fails", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    const failure = new Error("sns down");
    const { service } = build(repository, {
      notifier: { publish: () => Promise.reject(failure) },
    });
    await expect(service.checkAndClose(BATCH_ID, QUEUE_URL)).rejects.toBe(failure);
    expect(repository.status).toBe("OPEN");
  });

  it("propagates the Publish error even if reopening also fails", async () => {
    const repository = new FakeRepository(["SUCCEEDED"]);
    repository.reopenBatch = () => Promise.reject(new Error("ddb down"));
    const failure = new Error("sns down");
    const { service } = build(repository, { notifier: { publish: () => Promise.reject(failure) } });
    await expect(service.checkAndClose(BATCH_ID, QUEUE_URL)).rejects.toBe(failure);
  });

  it("schedules the next check at lastActivityAt plus the quiet period", async () => {
    const { service, scheduleCheck } = build(new FakeRepository());
    await service.scheduleNextCheck(BATCH_ID, 1, LAST_ACTIVITY);
    expect(scheduleCheck).toHaveBeenCalledWith(
      BATCH_ID,
      1,
      new Date(Date.parse(LAST_ACTIVITY) + 600_000),
    );
  });
});

describe("completion report", () => {
  it("contains only identifier, counts and timestamps", () => {
    const counts = { PENDING: 0, SUCCEEDED: 2, FAILED: 1, SKIPPED: 3, REJECTED: 4 };
    const report = buildCompletionReport(BATCH_ID, counts, START, LAST_ACTIVITY);
    expect(Object.keys(report).sort()).toEqual(
      ["batchId", "failed", "finishedAt", "processed", "rejected", "skipped", "startedAt"].sort(),
    );
    const message = formatCompletionMessage(report);
    expect(message.body).toContain("Videos en total: 10");
    expect(message.body).not.toMatch(/\.mp4|source\//i);
  });
});
