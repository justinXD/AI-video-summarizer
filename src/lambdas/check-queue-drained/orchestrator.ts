/**
 * Orquestación de `CheckQueueDrained` (Algoritmo 5 del diseño): modos `VIDEO_RESULT`
 * y `BATCH_CHECK`, decisión de verificación diferida y métricas. No conoce AWS ni
 * variables de entorno: recibe sus dependencias por inyección.
 */
import type { Logger } from "../../shared/logger.ts";
import type { MetricsEmitter } from "../../shared/metrics.ts";
import type { CheckInput, CheckOutput } from "./check-input.ts";
import type { BatchEvaluation, CheckResult, PendingWork } from "./service.ts";

/** Subconjunto de `CheckQueueDrainedService` que usa el orquestador. */
export interface CheckService {
  readonly quietPeriodSeconds: number;
  recordResult(
    batchId: string,
    jobName: string,
    outcome: "SUCCEEDED" | "FAILED",
    errorName?: string,
  ): Promise<unknown>;
  checkAndClose(batchId: string, queueUrl: string): Promise<CheckResult>;
  scheduleNextCheck(batchId: string, nextCheckCount: number, lastActivityAt: string): Promise<void>;
}

/** Dependencias del orquestador de verificación, inyectadas para poder probarlo sin AWS. */
export interface CheckOrchestratorDeps {
  readonly service: CheckService;
  readonly metrics: Pick<MetricsEmitter, "emit">;
  readonly logger: Logger;
  /** Máximo de verificaciones diferidas por lote. */
  readonly maxRechecks: number;
}

/**
 * Procesa una invocación validada.
 *
 * - `VIDEO_RESULT`: registra el resultado (permite `FAILED` a `SUCCEEDED`; en un lote
 *   `CLOSED` solo actualiza el video, sin reabrir ni reenviar correo) y evalúa el lote; si falta reposo devuelve
 *   `recheckAfterSeconds = quietPeriodSeconds` mientras `recheckCount < maxRechecks`.
 * - `BATCH_CHECK`: evalúa el lote; si falta reposo reprograma mientras
 *   `checkCount < maxRechecks`. Con videos `PENDING` no reprograma ni cierra.
 * - Al agotar el límite emite `BatchCheckExhausted` y termina sin reintento.
 *
 * @throws Error de DynamoDB, SQS, SNS o Scheduler; el llamador decide el reintento.
 */
export async function checkQueueDrained(
  input: CheckInput,
  deps: CheckOrchestratorDeps,
): Promise<CheckOutput> {
  const { service } = deps;
  if (input.mode === "VIDEO_RESULT") {
    await service.recordResult(input.batchId, input.jobName, input.outcome, input.errorName);
  }

  const { evaluation, notificationSent } = await service.checkAndClose(
    input.batchId,
    input.queueUrl,
  );
  if (evaluation.alreadyClosed) {
    return toOutput(evaluation, notificationSent, 0);
  }
  deps.metrics.emit("PendingWork", totalPending(evaluation.pending));

  const recheckAfterSeconds = evaluation.isBatchComplete
    ? 0
    : await handleNotComplete(input, evaluation, deps);
  return toOutput(evaluation, notificationSent, recheckAfterSeconds);
}

/** Decide qué hacer cuando el lote no puede cerrarse todavía. Devuelve `recheckAfterSeconds`. */
async function handleNotComplete(
  input: CheckInput,
  evaluation: BatchEvaluation,
  deps: CheckOrchestratorDeps,
): Promise<number> {
  // Con trabajo pendiente no se reprograma: el resultado del video pendiente hará el cierre.
  if (!isIdle(evaluation.pending)) return 0;

  const attempts = input.mode === "VIDEO_RESULT" ? input.recheckCount : input.checkCount;
  if (attempts >= deps.maxRechecks) {
    deps.metrics.emit("BatchCheckExhausted");
    deps.logger.warn("BatchCheckExhausted", {
      keys: { batchId: input.batchId, mode: input.mode },
      counts: { attempts },
    });
    return 0;
  }
  if (input.mode === "VIDEO_RESULT") return deps.service.quietPeriodSeconds;

  await deps.service.scheduleNextCheck(
    input.batchId,
    input.checkCount + 1,
    evaluation.lastActivityAt,
  );
  return 0;
}

function isIdle(pending: PendingWork): boolean {
  return pending.videosPending === 0 && totalPending(pending) === 0;
}

function totalPending(pending: PendingWork): number {
  return (
    pending.videosPending + pending.queueVisible + pending.queueInFlight + pending.queueDelayed
  );
}

function toOutput(
  evaluation: BatchEvaluation,
  notificationSent: boolean,
  recheckAfterSeconds: number,
): CheckOutput {
  return {
    isBatchComplete: evaluation.isBatchComplete,
    notificationSent,
    recheckAfterSeconds,
    pending: evaluation.pending,
  };
}
