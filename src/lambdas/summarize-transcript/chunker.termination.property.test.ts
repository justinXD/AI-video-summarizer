import fc from "fast-check";
import { describe, it } from "vitest";
import { chunkSegments } from "./chunker.ts";
import type { TranscriptSegment } from "./transcript-parser.ts";

/**
 * Feature: video-seminar-summarizer, Property 6: Terminación del fragmentado
 *
 * **Validates: Requirements 5.4**
 */

/** Segmentos con `startSeconds` estrictamente crecientes y textos que pueden superar el objetivo. */
const segmentsArbitrary: fc.Arbitrary<TranscriptSegment[]> = fc
  .array(
    fc.record({
      gap: fc.integer({ min: 1, max: 30 }),
      text: fc.string({ minLength: 0, maxLength: 400 }),
    }),
    { maxLength: 60 },
  )
  .map((items) => {
    let startSeconds = 0;
    return items.map(({ gap, text }) => {
      startSeconds += gap;
      return { startSeconds, text };
    });
  });

/** `targetTokens > overlapTokens >= 0`, con solapamiento a menudo cercano al objetivo. */
const limitsArbitrary: fc.Arbitrary<{ targetTokens: number; overlapTokens: number }> = fc
  .integer({ min: 1, max: 200 })
  .chain((targetTokens) =>
    fc
      .oneof(
        fc.integer({ min: 0, max: targetTokens - 1 }),
        fc.integer({ min: Math.max(0, targetTokens - 3), max: targetTokens - 1 }),
      )
      .map((overlapTokens) => ({ targetTokens, overlapTokens })),
  );

describe("Property 6: Terminación del fragmentado", () => {
  it("termina con fragmentos acotados por el número de segmentos y progreso en cada iteración", () => {
    fc.assert(
      fc.property(
        segmentsArbitrary,
        limitsArbitrary,
        (segments, { targetTokens, overlapTokens }) => {
          const chunks = chunkSegments(segments, targetTokens, overlapTokens);

          if (chunks.length > segments.length) return false;
          if (segments.length > 0 && chunks.length === 0) return false;

          // Progreso: cada fragmento comienza estrictamente después del anterior.
          for (let i = 1; i < chunks.length; i += 1) {
            if (chunks[i].startSeconds <= chunks[i - 1].startSeconds) return false;
          }
          return true;
        },
      ),
      { numRuns: 100 },
    );
  });
});
