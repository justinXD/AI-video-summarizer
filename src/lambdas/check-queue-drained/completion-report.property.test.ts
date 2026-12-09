/**
 * Feature: video-seminar-summarizer, Property 14: Reporte consistente
 *
 * Para cualquier conteo por estado, `processed + skipped + failed + rejected` es igual
 * al total de videos del lote (sin `PENDING`) y el mensaje no contiene nombres de
 * archivo ni claves de objeto.
 *
 * **Validates: Requirements 9.2, 9.3**
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { StatusCounts } from "../../shared/batch-state-repository.js";
import {
  buildCompletionReport,
  formatCompletionMessage,
  totalVideos,
} from "./completion-report.js";

const MIN_RUNS = 100;

const countArb = fc.nat({ max: 1000 });
const countsArb = fc.record({
  SUCCEEDED: countArb,
  SKIPPED: countArb,
  FAILED: countArb,
  REJECTED: countArb,
});
const batchIdArb = fc.stringMatching(/^batch-[0-9a-f]{8}$/);
const isoDateArb = fc
  .date({
    min: new Date("2020-01-01T00:00:00Z"),
    max: new Date("2035-01-01T00:00:00Z"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());
/** Nombres y claves con marcador único para detectar cualquier filtración. */
const fileNameArb = fc.stringMatching(/^[a-z0-9]{6,12}$/).map((value) => `LEAK${value}.mp4`);
const objectKeyArb = fileNameArb.map((name) => `incoming/LEAKKEY/${name}`);

describe("Property 14: Reporte consistente", () => {
  it("la suma de los cuatro conteos es el total de videos del lote", () => {
    fc.assert(
      fc.property(
        batchIdArb,
        countsArb,
        isoDateArb,
        isoDateArb,
        (batchId, counts, startedAt, finishedAt) => {
          const statusCounts: StatusCounts = { PENDING: 0, ...counts };
          const report = buildCompletionReport(batchId, statusCounts, startedAt, finishedAt);
          const expectedTotal = counts.SUCCEEDED + counts.SKIPPED + counts.FAILED + counts.REJECTED;

          expect(report.processed + report.skipped + report.failed + report.rejected).toBe(
            expectedTotal,
          );
          expect(totalVideos(report)).toBe(expectedTotal);
          expect(report.processed).toBe(counts.SUCCEEDED);
          expect(report.skipped).toBe(counts.SKIPPED);
          expect(report.failed).toBe(counts.FAILED);
          expect(report.rejected).toBe(counts.REJECTED);
          expect(formatCompletionMessage(report).body).toContain(
            `Videos en total: ${expectedTotal}`,
          );
        },
      ),
      { numRuns: MIN_RUNS },
    );
  });

  it("el mensaje no contiene nombres de archivo ni claves de los videos del lote", () => {
    fc.assert(
      fc.property(
        batchIdArb,
        countsArb,
        fc.array(fc.tuple(fileNameArb, objectKeyArb), { maxLength: 10 }),
        isoDateArb,
        isoDateArb,
        (batchId, counts, videos, startedAt, finishedAt) => {
          const report = buildCompletionReport(
            batchId,
            { PENDING: 0, ...counts },
            startedAt,
            finishedAt,
          );
          const { subject, body } = formatCompletionMessage(report);
          const text = `${subject}\n${body}`;

          expect(text).not.toContain("LEAK");
          for (const [fileName, objectKey] of videos) {
            expect(text).not.toContain(fileName);
            expect(text).not.toContain(objectKey);
          }
          expect(text).not.toMatch(/\.(mp4|mov|mkv|avi|webm)\b/i);
        },
      ),
      { numRuns: MIN_RUNS },
    );
  });
});
