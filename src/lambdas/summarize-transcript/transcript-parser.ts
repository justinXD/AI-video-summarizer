/**
 * Convierte la salida JSON de Amazon Transcribe en segmentos de texto con tiempos.
 * No registra ni conserva el contenido de la transcripción fuera de los valores devueltos.
 */

import { EmptyTranscriptError, InvalidTranscriptError } from "../../shared/errors.ts";

/** Ítem de la salida de Amazon Transcribe (palabra o puntuación). */
export interface TranscribeItem {
  readonly type?: string;
  readonly start_time?: string;
  readonly alternatives?: ReadonlyArray<{ readonly content?: string }>;
}

/** Subconjunto de la salida JSON de Transcribe que usa el parser. Sin diarización. */
export interface TranscribeOutputJson {
  readonly results?: { readonly items?: readonly TranscribeItem[] };
}

/** Oración o grupo de palabras con la marca de tiempo de su primera palabra. */
export interface TranscriptSegment {
  readonly startSeconds: number;
  readonly text: string;
}

/** Máximo de palabras por segmento cuando no aparece puntuación final. */
export const MAX_WORDS_PER_SEGMENT = 40;

const SENTENCE_END = /^[.?!]+$/;

function isValidSeconds(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Convierte el JSON de Transcribe en segmentos con marca de tiempo.
 * Agrupa palabras hasta una puntuación final (`.`, `?`, `!`) o hasta
 * {@link MAX_WORDS_PER_SEGMENT} palabras. No emite etiquetas de hablante.
 *
 * Una palabra sin `start_time` válido hereda el último inicio conocido, de modo que
 * `startSeconds` nunca decrece. La puntuación se pega a la palabra anterior.
 *
 * @param output JSON de salida de Transcribe.
 * @returns Segmentos ordenados por `startSeconds`, nunca vacío.
 * @throws InvalidTranscriptError si `results.items` no es un arreglo.
 * @throws EmptyTranscriptError si no hay ninguna palabra.
 */
export function parseTranscript(output: TranscribeOutputJson): TranscriptSegment[] {
  const items = output?.results?.items;
  if (!Array.isArray(items)) {
    throw new InvalidTranscriptError("Transcribe output has no results.items array");
  }

  const segments: TranscriptSegment[] = [];
  let words: string[] = [];
  let segmentStart = 0;
  let lastKnownStart = 0;

  const flush = (): void => {
    if (words.length === 0) return;
    segments.push({ startSeconds: segmentStart, text: words.join(" ") });
    words = [];
  };

  for (const item of items) {
    const content = (item?.alternatives?.[0]?.content ?? "").trim();
    if (content === "") continue;

    if (item.type === "punctuation") {
      if (words.length === 0) continue;
      words[words.length - 1] += content;
      if (SENTENCE_END.test(content)) flush();
      continue;
    }

    const parsedStart = Number(item.start_time);
    if (item.start_time !== undefined && isValidSeconds(parsedStart)) {
      lastKnownStart = Math.max(lastKnownStart, parsedStart);
    }
    if (words.length === 0) segmentStart = lastKnownStart;
    words.push(content);
    if (words.length >= MAX_WORDS_PER_SEGMENT) flush();
  }
  flush();

  if (segments.length === 0) {
    throw new EmptyTranscriptError("Transcript contains no words");
  }
  return segments;
}
