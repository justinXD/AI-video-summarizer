/**
 * Reporte de finalización de lote (Componente 6 del diseño).
 *
 * El reporte contiene únicamente el identificador del lote, conteos por estado y
 * marcas de tiempo. Nunca incluye nombres de archivo, claves de objeto ni contenido
 * (Requirements 9.2 y 12.4): los tipos de entrada no tienen dónde llevarlos.
 */
import type { StatusCounts } from "../../shared/batch-state-repository.ts";

/** Reporte enviado al topic de notificaciones cuando un lote termina. */
export interface CompletionReport {
  readonly batchId: string;
  /** Videos en estado `SUCCEEDED`. */
  readonly processed: number;
  /** Videos en estado `SKIPPED` (el resumen ya existía). */
  readonly skipped: number;
  /** Videos en estado `FAILED`. */
  readonly failed: number;
  /** Videos en estado `REJECTED` (archivo no válido). */
  readonly rejected: number;
  /** Instante de creación del lote (ISO 8601). */
  readonly startedAt: string;
  /** Instante de cierre del lote (ISO 8601). */
  readonly finishedAt: string;
}

/** Mensaje listo para publicar en SNS. */
export interface CompletionMessage {
  readonly subject: string;
  readonly body: string;
}

/**
 * Construye el reporte a partir de los conteos del lote. Los `PENDING` no se
 * incluyen: un lote solo se cierra sin pendientes, de modo que la suma de los
 * cuatro conteos es el total de videos registrados (Requirement 9.3).
 *
 * @param batchId Identificador del lote.
 * @param counts Conteo de videos por estado.
 * @param startedAt Instante de creación del lote.
 * @param finishedAt Instante de cierre del lote.
 */
export function buildCompletionReport(
  batchId: string,
  counts: StatusCounts,
  startedAt: string,
  finishedAt: string,
): CompletionReport {
  return {
    batchId,
    processed: counts.SUCCEEDED,
    skipped: counts.SKIPPED,
    failed: counts.FAILED,
    rejected: counts.REJECTED,
    startedAt,
    finishedAt,
  };
}

/** Total de videos que cubre el reporte (suma de los cuatro conteos). */
export function totalVideos(report: CompletionReport): number {
  return report.processed + report.skipped + report.failed + report.rejected;
}

/**
 * Da formato de texto plano al reporte para el correo. Solo interpola el
 * identificador, números y marcas de tiempo del reporte.
 */
export function formatCompletionMessage(report: CompletionReport): CompletionMessage {
  const body = [
    `Lote: ${report.batchId}`,
    `Inicio: ${report.startedAt}`,
    `Fin: ${report.finishedAt}`,
    "",
    `Videos en total: ${totalVideos(report)}`,
    `Procesados con éxito: ${report.processed}`,
    `Omitidos (resumen existente): ${report.skipped}`,
    `Fallidos: ${report.failed}`,
    `Rechazados (archivo no válido): ${report.rejected}`,
  ].join("\n");
  return { subject: `Lote de videos finalizado (${totalVideos(report)} videos)`, body };
}
