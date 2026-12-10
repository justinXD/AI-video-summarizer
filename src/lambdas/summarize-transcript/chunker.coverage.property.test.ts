import fc from "fast-check";
import { describe, it } from "vitest";
import { chunkSegments } from "./chunker.ts";
import type { TranscriptSegment } from "./transcript-parser.ts";

/**
 * Feature: video-seminar-summarizer, Property 5: Cobertura del fragmentado
 *
 * **Validates: Requirements 5.6**
 */

const MIN_RUNS = 100;
const SEGMENT_ID_PATTERN = /^\[\d+:\d{2}\] #(\d+)#/;

/** Segmentos ordenados con texto único (`#i#`) y sin saltos de línea. */
const segmentsArbitrary = fc
  .array(
    fc.record({
      gapSeconds: fc.integer({ min: 0, max: 120 }),
      body: fc.string({ maxLength: 200 }).map((value) => value.replace(/[\r\n]/g, " ")),
    }),
    { maxLength: 80 },
  )
  .map((items) => {
    let startSeconds = 0;
    return items.map<TranscriptSegment>((item, index) => {
      startSeconds += item.gapSeconds;
      return { startSeconds, text: `#${index}# ${item.body}` };
    });
  });

/** `targetTokens > overlapTokens >= 0`. */
const paramsArbitrary = fc
  .tuple(fc.integer({ min: 1, max: 400 }), fc.integer({ min: 0, max: 399 }))
  .filter(([target, overlap]) => target > overlap);

/** Índices de segmento, en orden, de todas las líneas de un fragmento. */
function segmentIndicesOf(text: string): number[] {
  return text.split("\n").map((line) => {
    const match = SEGMENT_ID_PATTERN.exec(line);
    if (!match) throw new Error(`Línea sin identificador de segmento: ${line}`);
    return Number(match[1]);
  });
}

describe("Property 5: Cobertura del fragmentado", () => {
  it("todo segmento aparece en algún fragmento y el orden se preserva", () => {
    fc.assert(
      fc.property(segmentsArbitrary, paramsArbitrary, (segments, [target, overlap]) => {
        const chunks = chunkSegments(segments, target, overlap);
        const covered = new Set<number>();
        let highestIndex = -1;

        for (const chunk of chunks) {
          const indices = segmentIndicesOf(chunk.text);
          // Cada fragmento es una corrida contigua y ascendente de segmentos.
          if (!indices.every((value, i) => i === 0 || value === indices[i - 1] + 1)) return false;
          // Puede solapar con lo anterior, pero sin dejar huecos (segmentos omitidos).
          if (indices[0] > highestIndex + 1) return false;
          indices.forEach((value) => covered.add(value));
          highestIndex = Math.max(highestIndex, indices[indices.length - 1]);
        }

        return covered.size === segments.length && segments.every((_, index) => covered.has(index));
      }),
      { numRuns: MIN_RUNS },
    );
  });

  it("el orden de startSeconds no decrece dentro y entre fragmentos", () => {
    fc.assert(
      fc.property(segmentsArbitrary, paramsArbitrary, (segments, [target, overlap]) => {
        const chunks = chunkSegments(segments, target, overlap);
        const starts = chunks.map((chunk) => chunk.startSeconds);
        const startsOrdered = starts.every((value, i) => i === 0 || value >= starts[i - 1]);
        // El solapamiento repite segmentos entre fragmentos, así que el orden se comprueba
        // dentro de cada fragmento; entre fragmentos lo garantiza `startsOrdered`.
        const orderedWithinChunks = chunks.every((chunk) => {
          const times = segmentIndicesOf(chunk.text).map((index) => segments[index].startSeconds);
          return times.every((value, i) => i === 0 || value >= times[i - 1]);
        });
        return startsOrdered && orderedWithinChunks;
      }),
      { numRuns: MIN_RUNS },
    );
  });
});
