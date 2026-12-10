import fc from "fast-check";
import { describe, it } from "vitest";
import { buildSummaryKey } from "../../shared/naming.ts";
import { MAX_VIDEO_SIZE_BYTES } from "../../shared/video-work-message.ts";
import { validateObject, type SourceObject } from "./service.ts";

/**
 * Feature: video-seminar-summarizer, Property 12: No regeneración de resúmenes existentes.
 *
 * **Validates: Requirements 2.2, 2.6**
 */

const MIN_RUNS = 100;
const MP4_HEADER = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);

/** Segmento de clave dentro de la lista blanca, sin `..` ni espacios en los extremos problemáticos. */
const keySegment = fc.stringMatching(/^[A-Za-z0-9_\- ()]{1,20}$/);

/** Clave válida: segmentos opcionales de carpeta y extensión `.mp4` en cualquier combinación de mayúsculas. */
const validMp4Key = fc
  .tuple(
    fc.array(keySegment, { minLength: 1, maxLength: 4 }),
    fc.constantFrom(".mp4", ".MP4", ".Mp4"),
  )
  .map(([segments, extension]) => `${segments.join("/")}${extension}`);

const validSize = fc.integer({ min: 1, max: MAX_VIDEO_SIZE_BYTES });

const isoDate = fc
  .date({
    min: new Date("2020-01-01T00:00:00Z"),
    max: new Date("2100-01-01T00:00:00Z"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());

const sourceObject: fc.Arbitrary<SourceObject> = fc.record({
  bucket: fc.constantFrom("source-bucket", "otro-bucket"),
  key: validMp4Key,
  etag: fc.stringMatching(/^[0-9a-f]{32}$/),
  sizeBytes: validSize,
  submittedAt: isoDate,
});

describe("Property 12: no regeneración de resúmenes existentes", () => {
  it("devuelve skip-already-summarized y nunca enqueue cuando el resumen existe", async () => {
    await fc.assert(
      fc.asyncProperty(sourceObject, async (object) => {
        const expectedSummaryKey = buildSummaryKey(object.key);
        const outcome = await validateObject(object, {
          inspector: { readHeader: async () => MP4_HEADER },
          summaries: { exists: async (summaryKey) => summaryKey === expectedSummaryKey },
        });
        return (
          outcome.kind === "skip-already-summarized" && outcome.summaryKey === expectedSummaryKey
        );
      }),
      { numRuns: MIN_RUNS },
    );
  });
});
