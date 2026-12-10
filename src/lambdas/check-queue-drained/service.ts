/**
 * Servicio de `CheckQueueDrained` (Componente 6 del diseño).
 *
 * Registra el resultado de cada video, evalúa si el lote terminó y, solo en la
 * invocación que gana la transición condicional `OPEN` a `CLOSED`, publica un único
 * mensaje de finalización. Si `Publish` falla, revierte el lote a `OPEN` y propaga
 * el error para que Step Functions reintente. Los modos de invocación, las
 * decisiones de reintento y las métricas pertenecen al handler.
 */
import type { BatchCloseScheduler } from "../../shared/batch-close-scheduler.ts";
import {
  BatchStateError,
  type BatchStateRepository,
  type FinalizeResult,
  type StatusCounts,
} from "../../shared/batch-state-repository.ts";
import type { Logger } from "../../shared/logger.ts";
import type { VideoOutcome } from "../../shared/statuses.ts";
import {
  buildCompletionReport,
  formatCompletionMessage,
  type CompletionMessage,
  type CompletionReport,
} from "./completion-report.ts";

const MILLISECONDS_PER_SECOND = 1000;

/** Valor por defecto del periodo de reposo (Requirement 7.8). */
export const DEFAULT_QUIET_PERIOD_SECONDS = 600;

/** Mensajes de la cola de trabajo por categoría (atributos de `GetQueueAttributes`). */
export interface QueueDepth {
  /** `ApproximateNumberOfMessages`. */
  readonly visible: number;
  /** `ApproximateNumberOfMessagesNotVisible`. */
  readonly inFlight: number;
  /** `ApproximateNumberOfMessagesDelayed`. */
  readonly delayed: number;
}

/** Puerto de lectura de la cola de trabajo. */
export interface QueueDepthReader {
  /**
   * Lee los contadores de la cola.
   * @throws Error del cliente subyacente si la lectura falla.
   */
  getDepth(queueUrl: string): Promise<QueueDepth>;
}

/** Puerto de publicación del aviso de finalización. */
export interface CompletionNotifier {
  /**
   * Publica el mensaje de finalización en el topic de notificaciones.
   * @throws Error del cliente subyacente si la publicación falla.
   */
  publish(message: CompletionMessage): Promise<void>;
}

/** Cantidades pendientes que impiden cerrar el lote. */
export interface PendingWork {
  readonly videosPending: number;
  readonly queueVisible: number;
  readonly queueInFlight: number;
  readonly queueDelayed: number;
}

/** Entradas de la regla `isBatchComplete`. */
export interface BatchCompletionInputs {
  readonly pending: PendingWork;
  /** `lastActivityAt` del lote (ISO 8601). */
  readonly lastActivityAt: string;
  readonly now: Date;
  readonly quietPeriodSeconds: number;
}

/**
 * Regla de lote terminado (Requirement 7.3): sin videos `PENDING`, cola sin mensajes
 * visibles, en vuelo ni demorados, y al menos `quietPeriodSeconds` desde la última actividad.
 */
export function isBatchComplete(inputs: BatchCompletionInputs): boolean {
  const { pending } = inputs;
  const queueIsEmpty =
    pending.queueVisible === 0 && pending.queueInFlight === 0 && pending.queueDelayed === 0;
  return pending.videosPending === 0 && queueIsEmpty && isQuietPeriodElapsed(inputs);
}

/** Indica si transcurrió el periodo de reposo desde la última actividad. */
export function isQuietPeriodElapsed(
  inputs: Pick<BatchCompletionInputs, "lastActivityAt" | "now" | "quietPeriodSeconds">,
): boolean {
  const lastActivityMs = Date.parse(inputs.lastActivityAt);
  if (Number.isNaN(lastActivityMs)) return false;
  return (
    inputs.now.getTime() - lastActivityMs >= inputs.quietPeriodSeconds * MILLISECONDS_PER_SECOND
  );
}

/** Resultado de evaluar un lote. */
export interface BatchEvaluation {
  readonly batchId: string;
  /** El lote ya estaba `CLOSED`: no se debe cerrar ni notificar. */
  readonly alreadyClosed: boolean;
  readonly isBatchComplete: boolean;
  readonly pending: PendingWork;
  readonly counts: StatusCounts;
  readonly lastActivityAt: string;
}

/** Resultado de evaluar y, si corresponde, cerrar un lote. */
export interface CheckResult {
  readonly evaluation: BatchEvaluation;
  /** `true` solo en la invocación que ganó el cierre y publicó el mensaje. */
  readonly notificationSent: boolean;
}

/** Dependencias y parámetros del servicio de verificación de cola. */
export interface CheckQueueDrainedServiceOptions {
  readonly repository: BatchStateRepository;
  readonly queue: QueueDepthReader;
  readonly notifier: CompletionNotifier;
  readonly scheduler: BatchCloseScheduler;
  readonly logger: Logger;
  /** Periodo de reposo en segundos; por defecto {@link DEFAULT_QUIET_PERIOD_SECONDS}. */
  readonly quietPeriodSeconds?: number;
  /** Reloj inyectable para pruebas. */
  readonly now?: () => Date;
}

/**
 * Consulta el estado de la cola y del lote para decidir si el trabajo terminó.
 * @throws Error del SDK de AWS ante fallos transitorios.
 */
export class CheckQueueDrainedService {
  private readonly repository: BatchStateRepository;
  private readonly queue: QueueDepthReader;
  private readonly notifier: CompletionNotifier;
  private readonly scheduler: BatchCloseScheduler;
  private readonly logger: Logger;
  private readonly now: () => Date;
  readonly quietPeriodSeconds: number;

  /** @param options Dependencias y parámetros del servicio. */
  constructor(options: CheckQueueDrainedServiceOptions) {
    this.repository = options.repository;
    this.queue = options.queue;
    this.notifier = options.notifier;
    this.scheduler = options.scheduler;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.quietPeriodSeconds = options.quietPeriodSeconds ?? DEFAULT_QUIET_PERIOD_SECONDS;
  }

  /**
   * Registra el resultado de un video. Transiciones: `PENDING` a `SUCCEEDED`/`FAILED` y
   * `FAILED` a `SUCCEEDED` (reintento desde la DLQ). Es idempotente: repetir la llamada,
   * `FAILED` tras `FAILED` o cualquier resultado tras `SUCCEEDED` devuelve `already-final`
   * sin cambiar el estado (Requirement 7.2).
   *
   * El cambio de estado nunca reabre un lote `CLOSED` ni dispara un segundo correo:
   * `evaluate` marca `alreadyClosed` y `checkAndClose` no cierra ni publica. En un lote
   * `OPEN`, `countByStatus` lee el estado vigente, así que el conteo del correo refleja
   * la transición.
   *
   * @param errorName Solo el nombre del error, nunca su mensaje.
   * @throws BatchStateError si el video no existe en el lote.
   */
  recordResult(
    batchId: string,
    jobName: string,
    outcome: VideoOutcome,
    errorName?: string,
  ): Promise<FinalizeResult> {
    return this.repository.finalizeVideo(batchId, jobName, outcome, errorName);
  }

  /**
   * Evalúa el lote con lecturas consistentes: metadatos, conteos por estado y cola.
   * Los videos se leen antes que la cola; un video nuevo posterior a la lectura mueve
   * `lastActivityAt` y queda cubierto por el periodo de reposo.
   *
   * @throws BatchStateError si el lote no existe.
   */
  async evaluate(batchId: string, queueUrl: string): Promise<BatchEvaluation> {
    const batch = await this.repository.getBatch(batchId);
    if (batch === undefined) {
      throw new BatchStateError("Batch not found");
    }
    const counts = await this.repository.countByStatus(batchId);
    const depth = await this.queue.getDepth(queueUrl);
    const pending: PendingWork = {
      videosPending: counts.PENDING,
      queueVisible: depth.visible,
      queueInFlight: depth.inFlight,
      queueDelayed: depth.delayed,
    };
    return {
      batchId,
      alreadyClosed: batch.status === "CLOSED",
      isBatchComplete: isBatchComplete({
        pending,
        lastActivityAt: batch.lastActivityAt,
        now: this.now(),
        quietPeriodSeconds: this.quietPeriodSeconds,
      }),
      pending,
      counts,
      lastActivityAt: batch.lastActivityAt,
    };
  }

  /**
   * Evalúa el lote y, si terminó y sigue abierto, intenta cerrarlo y notificar.
   *
   * @throws Error de DynamoDB, SQS o SNS. Si falla `Publish`, el lote vuelve a `OPEN`
   *   antes de propagar el error.
   */
  async checkAndClose(batchId: string, queueUrl: string): Promise<CheckResult> {
    const evaluation = await this.evaluate(batchId, queueUrl);
    if (evaluation.alreadyClosed || !evaluation.isBatchComplete) {
      return { evaluation, notificationSent: false };
    }
    const notificationSent = await this.closeAndNotify(batchId);
    return { evaluation, notificationSent };
  }

  /**
   * Programa la siguiente verificación diferida en `lastActivityAt + quietPeriodSeconds`.
   * Idempotente (nombre determinista del schedule).
   *
   * @param nextCheckCount Número de la verificación a programar (0..maxRechecks).
   */
  scheduleNextCheck(
    batchId: string,
    nextCheckCount: number,
    lastActivityAt: string,
  ): Promise<void> {
    const runAt = new Date(
      Date.parse(lastActivityAt) + this.quietPeriodSeconds * MILLISECONDS_PER_SECOND,
    );
    return this.scheduler.scheduleCheck(batchId, nextCheckCount, runAt);
  }

  /**
   * Cierra el lote con `OPEN` a `CLOSED` y publica el mensaje solo si ganó la condición.
   * @returns `true` si esta invocación cerró el lote y publicó el mensaje.
   */
  private async closeAndNotify(batchId: string): Promise<boolean> {
    const closedAt = this.now();
    const wonClose = await this.repository.closeBatch(batchId, closedAt);
    if (!wonClose) return false;

    let report: CompletionReport;
    try {
      report = await this.buildReport(batchId, closedAt);
      await this.notifier.publish(formatCompletionMessage(report));
    } catch (error) {
      await this.revertClose(batchId);
      throw error;
    }
    // Fuera del try: un fallo de log no debe reabrir un lote ya notificado.
    this.logBatchComplete(report);
    return true;
  }

  private async buildReport(batchId: string, closedAt: Date): Promise<CompletionReport> {
    const batch = await this.repository.getBatch(batchId);
    if (batch === undefined) {
      throw new BatchStateError("Batch not found");
    }
    const counts = await this.repository.countByStatus(batchId);
    return buildCompletionReport(batchId, counts, batch.createdAt, closedAt.toISOString());
  }

  /** Reabre el lote; un fallo al revertir no debe ocultar el error original de la publicación. */
  private async revertClose(batchId: string): Promise<void> {
    try {
      await this.repository.reopenBatch(batchId);
    } catch (revertError) {
      this.logger.error("BatchReopenFailed", {
        keys: { batchId },
        errorName: revertError instanceof Error ? revertError.name : undefined,
      });
    }
  }

  private logBatchComplete(report: CompletionReport): void {
    this.logger.info("BatchComplete", {
      keys: { batchId: report.batchId },
      counts: {
        processed: report.processed,
        skipped: report.skipped,
        failed: report.failed,
        rejected: report.rejected,
      },
    });
  }
}
