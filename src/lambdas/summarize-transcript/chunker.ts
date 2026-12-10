/**
 * Fragmentación de la transcripción en tramos contiguos que caben en la ventana de contexto,
 * con estimación de tokens sin dependencias externas.
 */

import type { TranscriptSegment } from "./transcript-parser.ts";

/** Fragmento contiguo de la transcripción listo para enviarse al modelo. */
export interface TranscriptChunk {
  readonly index: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
  /** Segmentos con marca `[mm:ss]` al inicio, uno por línea. */
  readonly text: string;
  readonly tokensEstimate: number;
}

/** Caracteres por token usados en la estimación conservadora para español. */
const CHARS_PER_TOKEN = 3;

/**
 * Estima tokens como `ceil(chars / 3)`.
 *
 * @param text Texto a medir.
 * @returns Estimación entera no negativa.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Formatea segundos como `[mm:ss]`; los minutos pueden superar 59 (sin horas). */
function formatTimestamp(totalSeconds: number): string {
  const whole = Math.floor(totalSeconds);
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}]`;
}

function formatLine(segment: TranscriptSegment): string {
  return `${formatTimestamp(segment.startSeconds)} ${segment.text}`;
}

/**
 * Fragmenta segmentos en bloques de aproximadamente `targetTokens`, cortando solo en
 * límites de segmento y repitiendo hasta `overlapTokens` al inicio del siguiente bloque.
 *
 * Terminación: el cursor de inicio avanza al menos un segmento por iteración, y cada
 * fragmento contiene al menos un segmento, aunque este solo supere `targetTokens`.
 *
 * @param segments Segmentos ordenados por `startSeconds`.
 * @param targetTokens Tokens objetivo por fragmento; debe ser mayor que `overlapTokens`.
 * @param overlapTokens Tokens de solapamiento entre fragmentos consecutivos (>= 0).
 * @returns Fragmentos con índices consecutivos desde 0; vacío si no hay segmentos.
 * @throws RangeError si `targetTokens > overlapTokens >= 0` no se cumple.
 */
export function chunkSegments(
  segments: readonly TranscriptSegment[],
  targetTokens: number,
  overlapTokens: number,
): TranscriptChunk[] {
  if (
    !Number.isFinite(targetTokens) ||
    !Number.isFinite(overlapTokens) ||
    overlapTokens < 0 ||
    targetTokens <= overlapTokens
  ) {
    throw new RangeError("chunkSegments requires targetTokens > overlapTokens >= 0");
  }

  const lines = segments.map(formatLine);
  // +1 por el salto de línea que separa cada segmento.
  const lineTokens = lines.map((line) => estimateTokens(line) + 1);
  const chunks: TranscriptChunk[] = [];

  let start = 0;
  while (start < segments.length) {
    let end = start;
    let tokens = 0;
    while (end < segments.length && (end === start || tokens + lineTokens[end] <= targetTokens)) {
      tokens += lineTokens[end];
      end += 1;
    }

    const text = lines.slice(start, end).join("\n");
    chunks.push({
      index: chunks.length,
      startSeconds: segments[start].startSeconds,
      endSeconds: segments[end - 1].startSeconds,
      text,
      tokensEstimate: estimateTokens(text),
    });

    if (end >= segments.length) break;
    start = nextStart(lineTokens, start, end, overlapTokens);
  }
  return chunks;
}

/** Retrocede desde `end` acumulando hasta `overlapTokens`, sin retroceder hasta `start`. */
function nextStart(
  lineTokens: readonly number[],
  start: number,
  end: number,
  overlapTokens: number,
): number {
  let next = end;
  let overlap = 0;
  while (next - 1 > start && overlap + lineTokens[next - 1] <= overlapTokens) {
    next -= 1;
    overlap += lineTokens[next];
  }
  // `next > start` siempre: el bucle nunca llega a `start`, lo que garantiza progreso.
  return next;
}
