/**
 * Property 4: Determinismo de nombres.
 *
 * **Validates: Requirements 3.2, 6.2**
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { buildJobName, buildSummaryKey, SUMMARY_PREFIX } from "./naming.ts";

const NUM_RUNS = 100;

const JOB_NAME_FORMAT = /^sum-[0-9a-f]{32}$/;

const alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
const segmentChars = [...alphanumeric, "-", "_", "."];

/** Segmento de clave sin `..` ni vacío, que no empieza ni termina con punto. */
const keySegment = fc
  .tuple(
    fc.constantFrom(...alphanumeric),
    fc.array(fc.constantFrom(...segmentChars), { maxLength: 12 }),
    fc.constantFrom(...alphanumeric),
  )
  .map(([first, middle, last]) => `${first}${middle.join("")}${last}`)
  .filter((segment) => !segment.includes(".."));

/** Parte de la clave anterior a la extensión (bien formada, puede contener `/`). */
const keyBase = fc.array(keySegment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));

/** Clave de video bien formada que termina en `.mp4` en minúsculas. */
const mp4Key = keyBase.map((base) => `${base}.mp4`);

/** Nombre de bucket S3 bien formado (sin `/`). */
const bucketName = fc
  .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-".split("")), {
    minLength: 3,
    maxLength: 20,
  })
  .map((chars) => chars.join(""));

/** ETag bien formado (hex, sin `/`). */
const etag = fc.stringMatching(/^[0-9a-f]{32}$/);

const jobInput = fc.record({ bucket: bucketName, key: mp4Key, etag });

describe("Property 4: Determinismo de nombres", () => {
  it("buildJobName es determinista y cumple ^sum-[0-9a-f]{32}$", () => {
    fc.assert(
      fc.property(jobInput, ({ bucket, key, etag: tag }) => {
        const first = buildJobName(bucket, key, tag);
        const second = buildJobName(bucket, key, tag);
        expect(first).toBe(second);
        expect(first).toMatch(JOB_NAME_FORMAT);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("buildJobName es inyectiva: entradas distintas producen nombres distintos", () => {
    fc.assert(
      fc.property(jobInput, jobInput, (a, b) => {
        fc.pre(a.bucket !== b.bucket || a.key !== b.key || a.etag !== b.etag);
        expect(buildJobName(a.bucket, a.key, a.etag)).not.toBe(
          buildJobName(b.bucket, b.key, b.etag),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("buildSummaryKey es determinista y reemplaza .mp4 por .md bajo summaries/", () => {
    fc.assert(
      fc.property(keyBase, (base) => {
        const key = `${base}.mp4`;
        const summaryKey = buildSummaryKey(key);
        expect(buildSummaryKey(key)).toBe(summaryKey);
        expect(summaryKey).toBe(`${SUMMARY_PREFIX}${base}.md`);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("buildSummaryKey es inyectiva sobre claves distintas", () => {
    fc.assert(
      fc.property(mp4Key, mp4Key, (a, b) => {
        fc.pre(a !== b);
        expect(buildSummaryKey(a)).not.toBe(buildSummaryKey(b));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("buildSummaryKey solo sustituye la extensión final: no la duplica ni toca otras .mp4", () => {
    fc.assert(
      fc.property(keyBase, fc.constantFrom(".mp4", ".MP4", ".Mp4"), (base, extension) => {
        const summaryKey = buildSummaryKey(`${base}${extension}`);
        expect(summaryKey.endsWith(".md")).toBe(true);
        expect(summaryKey.endsWith(".md.md")).toBe(false);
        expect(summaryKey).toBe(`${SUMMARY_PREFIX}${base}.md`);
        // Una extensión .mp4 intermedia se conserva; solo se reemplaza la final.
        expect(buildSummaryKey(`${base}.mp4.mp4`)).toBe(`${SUMMARY_PREFIX}${base}.mp4.md`);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
