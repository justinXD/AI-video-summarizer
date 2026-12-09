/**
 * Estados de video y de lote persistidos en la tabla `batch-state`.
 */

/** Estados posibles de un video dentro de un lote. */
export const VIDEO_STATUSES = ["PENDING", "SUCCEEDED", "FAILED", "SKIPPED", "REJECTED"] as const;
/** Estado de un video. */
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

/** Estados finales de un video: una vez alcanzados no cambian. */
export const FINAL_VIDEO_STATUSES = ["SUCCEEDED", "FAILED", "SKIPPED", "REJECTED"] as const;
/** Estado final de un video. */
export type FinalVideoStatus = (typeof FINAL_VIDEO_STATUSES)[number];

/** Resultado de una ejecución que `CheckQueueDrained` convierte en estado final. */
export type VideoOutcome = Extract<VideoStatus, "SUCCEEDED" | "FAILED">;

/** Estados posibles de un lote. El cierre `OPEN` a `CLOSED` es condicional y único. */
export const BATCH_STATUSES = ["OPEN", "CLOSED"] as const;
/** Estado de un lote. */
export type BatchStatus = (typeof BATCH_STATUSES)[number];

/** Razones por las que `ValidateAndEnqueue` rechaza un archivo. */
export const REJECT_REASONS = [
  "invalid-extension",
  "invalid-key",
  "invalid-signature",
  "empty-object",
  "too-large",
] as const;
/** Motivo de rechazo de un video. */
export type RejectReason = (typeof REJECT_REASONS)[number];

/** Indica si un estado de video es final (no admite más transiciones). */
export function isFinalVideoStatus(status: VideoStatus): status is FinalVideoStatus {
  return status !== "PENDING";
}
