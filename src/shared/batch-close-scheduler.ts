/**
 * Programador de cierre de lotes sobre EventBridge Scheduler (Requirement 8).
 *
 * Crea schedules únicos (`at(...)`) que invocan `CheckQueueDrained` en modo
 * `BATCH_CHECK`. La idempotencia no usa estado propio: el nombre del schedule es
 * determinista por `(batchId, checkCount)`, y un `ConflictException` (el schedule
 * ya existe) se trata como éxito. El número de verificaciones por lote queda
 * acotado a `maxRechecks + 1` (`checkCount` de 0 a `maxRechecks`).
 */
import {
  ActionAfterCompletion,
  ConflictException,
  CreateScheduleCommand,
  type SchedulerClient,
} from "@aws-sdk/client-scheduler";

/** Puerto usado por `ValidateAndEnqueue` y `CheckQueueDrained`. */
export interface BatchCloseScheduler {
  /**
   * Programa un `BATCH_CHECK` en `runAt`. Idempotente: si el schedule ya existe
   * se considera programado.
   *
   * @param batchId Identificador del lote (solo `[A-Za-z0-9_.-]`).
   * @param checkCount Número de verificación, entero de 0 a `maxRechecks`.
   * @param runAt Instante de ejecución. Si ya pasó (o está a menos de
   *   {@link MIN_LEAD_SECONDS}), se adelanta al mínimo que acepta el servicio.
   * @throws RangeError si `batchId` o `checkCount` no son válidos.
   * @throws Error propagado del SDK en cualquier fallo distinto de conflicto.
   */
  scheduleCheck(batchId: string, checkCount: number, runAt: Date): Promise<void>;
}

/** Configuración del adaptador; proviene de variables de entorno de la Lambda. */
export interface EventBridgeBatchCloseSchedulerConfig {
  /** Grupo de schedules (`video-summarizer-batch-close`). */
  readonly groupName: string;
  /** ARN de la Lambda `CheckQueueDrained`. */
  readonly targetArn: string;
  /** ARN del rol que el Scheduler asume para invocar la Lambda. */
  readonly roleArn: string;
  /** ARN de la cola `validatorDlq` para entregas fallidas. */
  readonly deadLetterArn: string;
  /** URL de la cola de trabajo, enviada en el payload del `BATCH_CHECK`. */
  readonly queueUrl: string;
  /** Máximo de verificaciones diferidas (`checkCount` válido: 0..maxRechecks). */
  readonly maxRechecks: number;
}

/** Margen mínimo entre ahora y la ejecución; el Scheduler tiene granularidad de minuto. */
export const MIN_LEAD_SECONDS = 60;

const MILLISECONDS_PER_SECOND = 1000;
const MAX_SCHEDULE_NAME_LENGTH = 64;
const SAFE_BATCH_ID = /^[A-Za-z0-9_.-]{1,40}$/;

/** Nombre determinista del schedule: `batch-<batchId>-c<checkCount>`. */
export function buildScheduleName(batchId: string, checkCount: number): string {
  if (!SAFE_BATCH_ID.test(batchId)) {
    throw new RangeError("batchId no es válido para un nombre de schedule");
  }
  const name = `batch-${batchId}-c${checkCount}`;
  if (name.length > MAX_SCHEDULE_NAME_LENGTH) {
    throw new RangeError("El nombre del schedule excede el máximo permitido");
  }
  return name;
}

/** Formato `at(yyyy-mm-ddThh:mm:ss)` en UTC, sin milisegundos. */
export function formatAtExpression(runAt: Date): string {
  return `at(${runAt.toISOString().slice(0, 19)})`;
}

/** Programador de verificaciones diferidas sobre EventBridge Scheduler (disparo único). */
export class EventBridgeBatchCloseScheduler implements BatchCloseScheduler {
  private readonly client: Pick<SchedulerClient, "send">;
  private readonly config: EventBridgeBatchCloseSchedulerConfig;
  private readonly now: () => Date;
  constructor(
    client: Pick<SchedulerClient, "send">,
    config: EventBridgeBatchCloseSchedulerConfig,
    now: () => Date = () => new Date(),
  ) {
    this.client = client;
    this.config = config;
    this.now = now;
  }

  /**
   * Crea o reemplaza la programación única de verificación.
   * @param batchId Lote a verificar.
   * @param checkCount Número de la verificación.
   * @param runAt Momento de ejecución.
   * @throws Error del SDK de Scheduler si la programación falla.
   */
  async scheduleCheck(batchId: string, checkCount: number, runAt: Date): Promise<void> {
    this.assertCheckCount(checkCount);
    if (Number.isNaN(runAt.getTime())) {
      throw new RangeError("runAt no es una fecha válida");
    }
    const name = buildScheduleName(batchId, checkCount);
    const earliest = this.now().getTime() + MIN_LEAD_SECONDS * MILLISECONDS_PER_SECOND;
    const effectiveRunAt = new Date(Math.max(runAt.getTime(), earliest));

    try {
      await this.client.send(
        new CreateScheduleCommand({
          Name: name,
          GroupName: this.config.groupName,
          ScheduleExpression: formatAtExpression(effectiveRunAt),
          ScheduleExpressionTimezone: "UTC",
          FlexibleTimeWindow: { Mode: "OFF" },
          ActionAfterCompletion: ActionAfterCompletion.DELETE,
          Target: {
            Arn: this.config.targetArn,
            RoleArn: this.config.roleArn,
            DeadLetterConfig: { Arn: this.config.deadLetterArn },
            Input: JSON.stringify({
              mode: "BATCH_CHECK",
              batchId,
              checkCount,
              queueUrl: this.config.queueUrl,
            }),
          },
        }),
      );
    } catch (error) {
      // Ya programado por un evento duplicado o concurrente: es el resultado buscado.
      if (error instanceof ConflictException) return;
      throw error;
    }
  }

  private assertCheckCount(checkCount: number): void {
    if (!Number.isInteger(checkCount) || checkCount < 0 || checkCount > this.config.maxRechecks) {
      throw new RangeError(`checkCount debe ser un entero entre 0 y ${this.config.maxRechecks}`);
    }
  }
}
