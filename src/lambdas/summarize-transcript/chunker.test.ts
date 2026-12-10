import { describe, expect, it } from "vitest";
import { chunkSegments, estimateTokens } from "./chunker.ts";
import type { TranscriptSegment } from "./transcript-parser.ts";

const makeSegments = (count: number, textLength = 60): TranscriptSegment[] =>
  Array.from({ length: count }, (_, i) => ({ startSeconds: i * 5, text: "x".repeat(textLength) }));

describe("estimateTokens", () => {
  it("uses ceil(chars / 3)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(2);
    expect(estimateTokens("abc")).toBe(1);
  });
});

describe("chunkSegments", () => {
  it("returns no chunks for no segments", () => {
    expect(chunkSegments([], 100, 10)).toEqual([]);
  });

  it("returns a single chunk with timestamps for a short transcript", () => {
    const chunks = chunkSegments([{ startSeconds: 65, text: "hola" }], 100, 10);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("[01:05] hola");
    expect(chunks[0].index).toBe(0);
  });

  it("covers all segments, overlaps, and keeps indices and starts ordered", () => {
    const segments = makeSegments(50);
    const chunks = chunkSegments(segments, 200, 60);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((chunk, i) => {
      expect(chunk.index).toBe(i);
      if (i > 0) expect(chunk.startSeconds).toBeGreaterThan(chunks[i - 1].startSeconds);
    });
    const joined = chunks.map((c) => c.text).join("\n");
    segments.forEach((s) =>
      expect(joined).toContain(`${String(Math.floor(s.startSeconds / 60)).padStart(2, "0")}:`),
    );
    expect(chunks[1].startSeconds).toBeLessThanOrEqual(chunks[0].endSeconds);
    expect(chunks[chunks.length - 1].endSeconds).toBe(segments[49].startSeconds);
  });

  it("terminates when a single segment exceeds the target", () => {
    const chunks = chunkSegments(makeSegments(3, 900), 100, 50);
    expect(chunks).toHaveLength(3);
  });

  it("terminates with zero overlap and with overlap near the target", () => {
    expect(chunkSegments(makeSegments(20), 100, 0).length).toBeGreaterThan(1);
    expect(chunkSegments(makeSegments(20), 100, 99).length).toBeGreaterThan(1);
  });

  it("rejects invalid parameters", () => {
    expect(() => chunkSegments(makeSegments(1), 10, 10)).toThrow(RangeError);
    expect(() => chunkSegments(makeSegments(1), 10, -1)).toThrow(RangeError);
  });
});
