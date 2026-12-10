/**
 * Handler de `ValidateAndEnqueue` (Componente 2 del diseño).
 *
 * Estructura:
 * - {@link processS3Event}: orquestación pura con dependencias inyectadas (testeable sin AWS).
 * - {@link handler}: composición mínima que lee la configuración del entorno, crea los adaptadores
 *   una sola vez por entorno de ejecución y delega en `processS3Event`.
 *
 * Variables de entorno (solo nombres y ubicaciones, sin secretos):
 * `BATCH_STATE_TABLE_NAME`, `WORK_QUEUE_URL`, `SUMMARIES_BUCKET_NAME`, `QUIET_PERIOD_SECONDS`,
 * `MAX_RECHECKS`, `SCHEDULE_GROUP_NAME`, `CHECK_QUEUE_DRAINED_ARN`, `SCHEDULER_ROLE_ARN`,
 * `VALIDATOR_DLQ_ARN`.
 *
 * Requirements: 3.1, 3.2, 3.6, 8.1, 8.2, 8.3, 13.1, 1.8.
 */
import type { S3Event, S3EventRecord } from "aws-lambda";
import { randomBytes } from "node:crypto";

import {
  getDynamoDocumentClient,
  getS3Client,
  getSchedulerClient,
  getSqsClient,
} from "../../shared/aws-clients.ts";
import {
  EventBridgeBatchCloseScheduler,
  type BatchCloseScheduler,
} from "../../shared/batch-close-scheduler.ts";
import {
  DynamoBatchStateRepository,
  type BatchStateRepository,
} from "../../shared/batch-state-repository.ts";
import { toErrorName, createLogger, type Logger } from "../../shared/logger.ts";
import { createMetricsEmitter, type MetricsEmitter } from "../../shared/metrics.ts";
import { buildJobName } from "../../shared/naming.ts";
import type { RejectReason } from "../../shared/statuses.ts";
import type { VideoWorkMessage } from "../../shared/video-work-message.ts";
import { S3ObjectInspector, S3SummaryRepository, SqsWorkQueue } from "./adapters.ts";
import { validateObject, type SourceObject, type ValidateAndEnqueuePorts } from "./service.ts";

const MILLISECONDS_PER_SECOND = 1000;
const FIRST_CHECK_COUNT = 0;
const BATCH_ID_RANDOM_BYTES = 2;

/** Dependencias de la orquestación. */
export interface HandlerDependencies {
  readonly ports: ValidateAndEnqueuePorts;
  readonly metrics: Pick<MetricsEmitter, "emit">;
  readonly logger: Pick<Logger, "info" | "warn" | "error">;
  /** Segundos de reposo sin actividad antes de verificar el cierre del lote. */
  readonly quietPeriodSeconds: number;
  readonly now?: () => Date;
}

/** Resumen del procesamiento de un evento, útil para pruebas y logs. */
export interface ProcessingSummary {
  readonly batchId: string;
  readonly enqueued: number;
  readonly skipped: number;
  readonly rejected: number;
  readonly failed: number;
  readonly closeScheduled: boolean;
}

/** Error lanzado al final cuando algún registro (o el cierre diferido) falló por causa transitoria. */
export class TransientProcessingError extends Error {
  readonly failedCount: number;
  /** @param failedCount Cantidad de registros que fallaron por causa transitoria. */
  constructor(failedCount: number) {
    super(`${failedCount} operation(s) failed transiently`);
    this.failedCount = failedCount;
    this.name = "TransientProcessingError";
  }
}

type RecordResult = "enqueued" | "skipped" | "rejected";

/**
 * Decodifica la clave de un evento S3: `+` equivale a espacio y el resto va codificado en URL.
 *
 * @param encodedKey Clave tal como llega en el evento.
 * @returns Clave decodificada; si la codificación es inválida se devuelve la clave sin decodificar
 *   (la validación posterior la rechazará por `invalid-key` o `invalid-extension`).
 */
export function decodeS3Key(encodedKey: string): string {
  const withSpaces = encodedKey.replace(/\+/g, " ");
  try {
    return decodeURIComponent(withSpaces);
  } catch {
    return withSpaces;
  }
}

/** Mapea un registro del evento S3 a los datos del objeto; el tamaño ausente se trata como 0. */
export function toSourceObject(record: S3EventRecord): SourceObject {
  return {
    bucket: record.s3.bucket.name,
    key: decodeS3Key(record.s3.object.key),
    etag: record.s3.object.eTag ?? "",
    sizeBytes: record.s3.object.size ?? 0,
    submittedAt: record.eventTime,
  };
}

/**
 * Procesa un evento S3: cada registro es independiente y el cierre diferido se programa solo si
 * no se encoló ningún video y no hay videos `PENDING`.
 *
 * @param event Evento S3 recibido.
 * @param deps Dependencias inyectadas.
 * @returns Resumen del procesamiento cuando todo salió bien.
 * @throws TransientProcessingError al final si algún registro o el cierre diferido falló, para que
 *   el reintento asíncrono repita el evento (las operaciones son idempotentes).
 * @throws Error si no se puede obtener el lote abierto (nada se procesó).
 */
export async function processS3Event(
  event: S3Event,
  deps: HandlerDependencies,
): Promise<ProcessingSummary> {
  const now = deps.now ?? (() => new Date());
  const { batchState } = deps.ports;
  const batchId = await batchState.openOrGetBatch(now());
  await batchState.touchActivity(batchId, now());

  const tally = { enqueued: 0, skipped: 0, rejected: 0, failed: 0 };
  for (const record of event.Records) {
    try {
      tally[await processRecord(record, batchId, deps)] += 1;
    } catch (error) {
      tally.failed += 1;
      deps.logger.error("record_failed", {
        keys: { batchId },
        errorName: toErrorName(error),
      });
    }
  }

  let failed = tally.failed;
  let closeScheduled = false;
  if (tally.enqueued === 0) {
    try {
      closeScheduled = await scheduleDeferredCloseIfIdle(batchId, deps, now);
    } catch (error) {
      failed += 1;
      deps.logger.error("close_schedule_failed", {
        keys: { batchId },
        errorName: toErrorName(error),
      });
    }
  }

  deps.logger.info("event_processed", {
    keys: { batchId },
    counts: { ...tally, failed, records: event.Records.length },
  });
  if (failed > 0) throw new TransientProcessingError(failed);
  return { batchId, ...tally, closeScheduled };
}

async function processRecord(
  record: S3EventRecord,
  batchId: string,
  deps: HandlerDependencies,
): Promise<RecordResult> {
  const object = toSourceObject(record);
  const { ports, metrics, logger } = deps;
  const jobName = buildJobName(object.bucket, object.key, object.etag);
  const outcome = await validateObject(object, ports);

  switch (outcome.kind) {
    case "enqueue": {
      const message: VideoWorkMessage = { ...outcome.message, batchId };
      // PENDING antes de SQS: el verificador nunca ve un lote vacío con mensajes en camino.
      await ports.batchState.registerVideo(batchId, message.jobName, "PENDING");
      await ports.queue.send(message);
      logger.info("video_enqueued", { keys: { batchId, jobName: message.jobName } });
      return "enqueued";
    }
    case "skip-already-summarized":
      await ports.batchState.registerVideo(batchId, jobName, "SKIPPED");
      metrics.emit("Skipped");
      logger.info("video_skipped", { keys: { batchId, jobName } });
      return "skipped";
    case "reject":
      await ports.batchState.registerVideo(batchId, jobName, "REJECTED", outcome.reason);
      metrics.emit("Rejected", 1, { Reason: outcome.reason satisfies RejectReason });
      logger.info("video_rejected", { keys: { batchId, jobName, reason: outcome.reason } });
      return "rejected";
  }
}

/**
 * Programa `BATCH_CHECK` (verificación 0) en `lastActivityAt + quietPeriodSeconds` si el lote no
 * tiene videos `PENDING`. El nombre determinista del schedule evita duplicados entre eventos.
 */
async function scheduleDeferredCloseIfIdle(
  batchId: string,
  deps: HandlerDependencies,
  now: () => Date,
): Promise<boolean> {
  const { batchState, scheduler } = deps.ports;
  if ((await batchState.countPending(batchId)) > 0) return false;

  const meta = await batchState.getBatch(batchId);
  const lastActivityAt = meta ? new Date(meta.lastActivityAt) : now();
  const runAt = new Date(
    lastActivityAt.getTime() + deps.quietPeriodSeconds * MILLISECONDS_PER_SECOND,
  );
  await scheduler.scheduleCheck(batchId, FIRST_CHECK_COUNT, runAt);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Composición (entorno de ejecución de Lambda)
// ---------------------------------------------------------------------------------------------

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function requireIntegerEnv(name: string): number {
  const value = Number(requireEnv(name));
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer`);
  }
  return value;
}

/** Identificador de lote con el formato del contrato: `b-YYYYMMDDTHHMMSSZ-xxxx`. */
function newBatchId(): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `b-${timestamp}Z-${randomBytes(BATCH_ID_RANDOM_BYTES).toString("hex")}`;
}

function createDependencies(): HandlerDependencies {
  const s3 = getS3Client();
  const batchState: BatchStateRepository = new DynamoBatchStateRepository({
    client: getDynamoDocumentClient(),
    tableName: requireEnv("BATCH_STATE_TABLE_NAME"),
    newBatchId,
  });
  const scheduler: BatchCloseScheduler = new EventBridgeBatchCloseScheduler(getSchedulerClient(), {
    groupName: requireEnv("SCHEDULE_GROUP_NAME"),
    targetArn: requireEnv("CHECK_QUEUE_DRAINED_ARN"),
    roleArn: requireEnv("SCHEDULER_ROLE_ARN"),
    deadLetterArn: requireEnv("VALIDATOR_DLQ_ARN"),
    queueUrl: requireEnv("WORK_QUEUE_URL"),
    maxRechecks: requireIntegerEnv("MAX_RECHECKS"),
  });
  return {
    ports: {
      inspector: new S3ObjectInspector(s3),
      summaries: new S3SummaryRepository(s3, requireEnv("SUMMARIES_BUCKET_NAME")),
      queue: new SqsWorkQueue(getSqsClient(), requireEnv("WORK_QUEUE_URL")),
      batchState,
      scheduler,
    },
    metrics: createMetricsEmitter(),
    logger: createLogger("ValidateAndEnqueue"),
    quietPeriodSeconds: requireIntegerEnv("QUIET_PERIOD_SECONDS"),
  };
}

let cachedDependencies: HandlerDependencies | undefined;

/** Punto de entrada de la Lambda. */
export const handler = async (event: S3Event): Promise<void> => {
  cachedDependencies ??= createDependencies();
  await processS3Event(event, cachedDependencies);
};
