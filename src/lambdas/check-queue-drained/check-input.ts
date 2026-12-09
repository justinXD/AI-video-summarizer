/**
 * Contrato de entrada y salida de `CheckQueueDrained` (Componente 6 del diseño) y
 * validación de la entrada en el borde de la Lambda.
 */
import { AppError } from "../../shared/errors.js";
import type { PendingWork } from "./service.js";

/** Entrada de verificación tras el resultado de un video. */
export interface VideoResultCheckInput {
  readonly mode: "VIDEO_RESULT";
  readonly batchId: string;
  readonly jobName: string;
  readonly outcome: "SUCCEEDED" | "FAILED";
  /** Solo el nombre del error, nunca el detalle. */
  readonly errorName?: string;
  readonly queueUrl: string;
  /** Verificaciones diferidas ya realizadas por el state machine (0..maxRechecks). */
  readonly recheckCount: number;
}

/** Evento de EventBridge Scheduler. */
export interface BatchCheckInput {
  readonly mode: "BATCH_CHECK";
  readonly batchId: string;
  /** 0..maxRechecks; limita las reprogramaciones. */
  readonly checkCount: number;
  readonly queueUrl: string;
}

/** Entrada de la Lambda: resultado de un video o verificación diferida de lote. */
export type CheckInput = VideoResultCheckInput | BatchCheckInput;

/** Salida de la verificación, devuelta a quien invoca. */
export interface CheckOutput {
  /** No quedan pendientes y el lote está en reposo. */
  readonly isBatchComplete: boolean;
  /** `true` solo en la ejecución que cerró el lote. */
  readonly notificationSent: boolean;
  /** 0 = no reintentar (solo modo `VIDEO_RESULT`). */
  readonly recheckAfterSeconds: number;
  readonly pending: PendingWork;
}

/** La entrada no cumple el contrato. No es reintentable: repetirla fallaría igual. */
export class InvalidCheckInputError extends AppError {
  readonly retryable = false;
}

const BATCH_ID = /^[A-Za-z0-9_.-]{1,40}$/;
const JOB_NAME = /^sum-[0-9a-f]{32}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/;
const MAX_QUEUE_URL_LENGTH = 2048;

/**
 * Valida y normaliza el evento recibido (Step Functions o Scheduler).
 * Los mensajes de error nunca reproducen valores de la entrada.
 *
 * @param maxRechecks Máximo de verificaciones diferidas; acota `checkCount` y `recheckCount`.
 * @throws InvalidCheckInputError si el evento no cumple las precondiciones.
 */
export function parseCheckInput(event: unknown, maxRechecks: number): CheckInput {
  const record = asRecord(event);
  const batchId = readMatching(record, "batchId", BATCH_ID);
  const queueUrl = readQueueUrl(record);

  if (record.mode === "BATCH_CHECK") {
    const checkCount = readCount(record, "checkCount", maxRechecks);
    return { mode: "BATCH_CHECK", batchId, checkCount, queueUrl };
  }
  if (record.mode === "VIDEO_RESULT") {
    const outcome = record.outcome;
    if (outcome !== "SUCCEEDED" && outcome !== "FAILED") {
      throw new InvalidCheckInputError("Field outcome is invalid");
    }
    const recheckCount = readCount(record, "recheckCount", maxRechecks);
    const jobName = readMatching(record, "jobName", JOB_NAME);
    const errorName =
      record.errorName === undefined ? undefined : readMatching(record, "errorName", ERROR_NAME);
    return {
      mode: "VIDEO_RESULT",
      batchId,
      jobName,
      outcome,
      ...(errorName !== undefined && { errorName }),
      queueUrl,
      recheckCount,
    };
  }
  throw new InvalidCheckInputError("Field mode is invalid");
}

function asRecord(event: unknown): Record<string, unknown> {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw new InvalidCheckInputError("Event must be an object");
  }
  return event as Record<string, unknown>;
}

function readMatching(record: Record<string, unknown>, field: string, pattern: RegExp): string {
  const value = record[field];
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new InvalidCheckInputError(`Field ${field} is invalid`);
  }
  return value;
}

function readQueueUrl(record: Record<string, unknown>): string {
  const value = record.queueUrl;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_QUEUE_URL_LENGTH) {
    throw new InvalidCheckInputError("Field queueUrl is invalid");
  }
  if (!URL.canParse(value) || new URL(value).protocol !== "https:") {
    throw new InvalidCheckInputError("Field queueUrl is invalid");
  }
  return value;
}

function readCount(record: Record<string, unknown>, field: string, max: number): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new InvalidCheckInputError(`Field ${field} is invalid`);
  }
  return value;
}
