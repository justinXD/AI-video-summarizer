import { ConflictException } from "@aws-sdk/client-scheduler";
import type { S3Event, S3EventRecord } from "aws-lambda";
import { describe, expect, it, vi } from "vitest";

import { EventBridgeBatchCloseScheduler } from "../../shared/batch-close-scheduler.ts";
import type { BatchStateRepository } from "../../shared/batch-state-repository.ts";
import { buildJobName, buildSummaryKey } from "../../shared/naming.ts";
import type { VideoWorkMessage } from "../../shared/video-work-message.ts";
import {
  decodeS3Key,
  processS3Event,
  TransientProcessingError,
  type HandlerDependencies,
} from "./handler.ts";

const BATCH_ID = "b-20250101T000000Z-abcd";
const QUIET_PERIOD_SECONDS = 600;
const LAST_ACTIVITY = "2025-01-01T00:00:00.000Z";
const MP4_HEADER = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);

function record(
  key: string,
  overrides: { etag?: string; size?: number; eventTime?: string } = {},
): S3EventRecord {
  return {
    eventTime: overrides.eventTime ?? "2025-01-01T00:00:00.000Z",
    s3: {
      bucket: { name: "source-bucket" },
      object: { key, eTag: overrides.etag ?? "etag-1", size: overrides.size ?? 1000 },
    },
  } as S3EventRecord;
}

const eventOf = (...records: S3EventRecord[]): S3Event => ({ Records: records });

interface HarnessOptions {
  existingSummaries?: string[];
  /** Claves (decodificadas) cuyo envío a SQS falla. */
  failSendFor?: string[];
  pending?: number;
  scheduleCheck?: (batchId: string, checkCount: number, runAt: Date) => Promise<void>;
}

function createHarness(options: HarnessOptions = {}) {
  const order: string[] = [];
  const sent: VideoWorkMessage[] = [];
  const registered: Array<{ jobName: string; status: string; reason?: string }> = [];
  const summaries = new Set(options.existingSummaries ?? []);
  const scheduleCheck = vi.fn(options.scheduleCheck ?? (async () => undefined));

  const batchState = {
    openOrGetBatch: async () => BATCH_ID,
    touchActivity: async () => undefined,
    registerVideo: async (_batchId: string, jobName: string, status: string, reason?: string) => {
      order.push(`register:${status}:${jobName}`);
      registered.push({ jobName, status, reason });
    },
    countPending: async () => options.pending ?? 0,
    getBatch: async () => ({ batchId: BATCH_ID, lastActivityAt: LAST_ACTIVITY }),
  } as unknown as BatchStateRepository;

  const emit = vi.fn();
  const deps: HandlerDependencies = {
    ports: {
      inspector: { readHeader: async () => MP4_HEADER },
      summaries: { exists: async (summaryKey) => summaries.has(summaryKey) },
      queue: {
        send: async (message) => {
          order.push(`send:${message.jobName}`);
          if (options.failSendFor?.includes(message.key)) throw new Error("sqs down");
          sent.push(message);
        },
      },
      batchState,
      scheduler: { scheduleCheck },
    },
    metrics: { emit },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    quietPeriodSeconds: QUIET_PERIOD_SECONDS,
  };
  return { deps, order, sent, registered, scheduleCheck, emit };
}

describe("decodeS3Key", () => {
  it("convierte + en espacio", () => {
    expect(decodeS3Key("charlas/seminario+1.mp4")).toBe("charlas/seminario 1.mp4");
  });

  it("decodifica secuencias %xx, incluido %2B como + literal", () => {
    expect(decodeS3Key("a%20b%2Bc%C3%B1.mp4")).toBe("a b+cñ.mp4");
  });

  it("devuelve la clave sin decodificar si la codificación es inválida", () => {
    expect(decodeS3Key("a%E0%A4%A.mp4")).toBe("a%E0%A4%A.mp4");
  });
});

describe("processS3Event", () => {
  it("usa la clave decodificada para el nombre del job y el resumen", async () => {
    const { deps, sent } = createHarness();
    await processS3Event(eventOf(record("charlas/seminario+1.mp4")), deps);
    expect(sent[0]?.key).toBe("charlas/seminario 1.mp4");
    expect(sent[0]?.summaryKey).toBe(buildSummaryKey("charlas/seminario 1.mp4"));
  });

  it("registra PENDING antes de enviar a SQS", async () => {
    const { deps, order } = createHarness();
    await processS3Event(eventOf(record("a.mp4")), deps);
    const jobName = buildJobName("source-bucket", "a.mp4", "etag-1");
    expect(order).toEqual([`register:PENDING:${jobName}`, `send:${jobName}`]);
  });

  it("omite un video con resumen existente aunque etag, tamaño y fecha sean distintos", async () => {
    const { deps, sent, registered, emit } = createHarness({
      existingSummaries: [buildSummaryKey("a.mp4")],
    });
    const summary = await processS3Event(
      eventOf(record("a.mp4", { etag: "nuevo", size: 7, eventTime: "2030-06-01T00:00:00.000Z" })),
      deps,
    );
    expect(summary).toMatchObject({ enqueued: 0, skipped: 1 });
    expect(sent).toEqual([]);
    expect(registered.map((r) => r.status)).toEqual(["SKIPPED"]);
    expect(emit).toHaveBeenCalledWith("Skipped");
  });

  it("procesa un evento mixto (enqueue + skip + reject) y no programa cierre", async () => {
    const { deps, sent, registered, scheduleCheck, emit } = createHarness({
      existingSummaries: [buildSummaryKey("done.mp4")],
    });
    const summary = await processS3Event(
      eventOf(record("new.mp4"), record("done.mp4"), record("notes.txt")),
      deps,
    );
    expect(summary).toMatchObject({
      enqueued: 1,
      skipped: 1,
      rejected: 1,
      failed: 0,
      closeScheduled: false,
    });
    expect(sent.map((m) => m.key)).toEqual(["new.mp4"]);
    expect(registered.map((r) => r.status).sort()).toEqual(["PENDING", "REJECTED", "SKIPPED"]);
    expect(registered.find((r) => r.status === "REJECTED")?.reason).toBe("invalid-extension");
    expect(emit).toHaveBeenCalledWith("Rejected", 1, { Reason: "invalid-extension" });
    expect(scheduleCheck).not.toHaveBeenCalled();
  });

  it("un registro fallido no afecta a los demás y se lanza error al final", async () => {
    const { deps, sent } = createHarness({ failSendFor: ["b.mp4"] });
    const run = processS3Event(eventOf(record("a.mp4"), record("b.mp4"), record("c.mp4")), deps);
    await expect(run).rejects.toBeInstanceOf(TransientProcessingError);
    await expect(run).rejects.toMatchObject({ failedCount: 1 });
    expect(sent.map((m) => m.key)).toEqual(["a.mp4", "c.mp4"]);
  });

  it("programa el cierre en lastActivityAt + periodo de reposo si nada se encoló", async () => {
    const { deps, scheduleCheck } = createHarness({
      existingSummaries: [buildSummaryKey("a.mp4")],
    });
    const summary = await processS3Event(eventOf(record("a.mp4")), deps);
    expect(summary.closeScheduled).toBe(true);
    expect(scheduleCheck).toHaveBeenCalledWith(
      BATCH_ID,
      0,
      new Date(Date.parse(LAST_ACTIVITY) + QUIET_PERIOD_SECONDS * 1000),
    );
  });

  it("no programa cierre si no se encoló nada pero hay videos PENDING", async () => {
    const { deps, scheduleCheck } = createHarness({
      existingSummaries: [buildSummaryKey("a.mp4")],
      pending: 2,
    });
    const summary = await processS3Event(eventOf(record("a.mp4")), deps);
    expect(summary.closeScheduled).toBe(false);
    expect(scheduleCheck).not.toHaveBeenCalled();
  });

  it("trata ConflictException del Scheduler como éxito", async () => {
    const harness = createHarness({ existingSummaries: [buildSummaryKey("a.mp4")] });
    const client = {
      send: vi
        .fn()
        .mockRejectedValue(
          new ConflictException({ message: "exists", Message: "exists", $metadata: {} }),
        ),
    };
    const scheduler = new EventBridgeBatchCloseScheduler(client, {
      groupName: "group",
      targetArn: "arn:aws:lambda:us-east-1:123456789012:function:check",
      roleArn: "arn:aws:iam::123456789012:role/scheduler",
      deadLetterArn: "arn:aws:sqs:us-east-1:123456789012:dlq",
      queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/work",
      maxRechecks: 6,
    });
    const deps = { ...harness.deps, ports: { ...harness.deps.ports, scheduler } };
    await expect(processS3Event(eventOf(record("a.mp4")), deps)).resolves.toMatchObject({
      closeScheduled: true,
      failed: 0,
    });
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it("falla el evento si el cierre diferido falla por otra causa", async () => {
    const { deps } = createHarness({
      existingSummaries: [buildSummaryKey("a.mp4")],
      scheduleCheck: async () => {
        throw new Error("scheduler down");
      },
    });
    await expect(processS3Event(eventOf(record("a.mp4")), deps)).rejects.toBeInstanceOf(
      TransientProcessingError,
    );
  });
});
