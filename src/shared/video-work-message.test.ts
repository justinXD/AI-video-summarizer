import { describe, expect, it } from "vitest";
import { isFinalVideoStatus } from "./statuses.ts";
import { validateVideoWorkMessage, type VideoWorkMessage } from "./video-work-message.ts";

const valid: VideoWorkMessage = {
  schemaVersion: 1,
  batchId: "b-20250115T140322Z-7f3a",
  bucket: "source-bucket",
  key: "seminarios/2025/ponencia-01.mp4",
  etag: "9b2cf535f27731c974343645a3985328",
  sizeBytes: 157286400,
  jobName: "sum-3f2a9c1e7b5d4a8e9c0b1d2e3f4a5b6c",
  summaryKey: "summaries/seminarios/2025/ponencia-01.md",
  submittedAt: "2025-01-15T14:03:22.000Z",
};

describe("validateVideoWorkMessage", () => {
  it("accepts a well-formed message", () => {
    expect(validateVideoWorkMessage(valid)).toEqual([]);
  });

  it("rejects path traversal, bad job names and out-of-range sizes", () => {
    expect(validateVideoWorkMessage({ ...valid, key: "a/../b.mp4" })).not.toEqual([]);
    expect(validateVideoWorkMessage({ ...valid, jobName: "sum-xyz" })).not.toEqual([]);
    expect(validateVideoWorkMessage({ ...valid, sizeBytes: 0 })).not.toEqual([]);
    expect(validateVideoWorkMessage({ ...valid, sizeBytes: 2_147_483_649 })).not.toEqual([]);
  });

  it("rejects a summaryKey that does not match the key", () => {
    expect(validateVideoWorkMessage({ ...valid, summaryKey: "summaries/other.md" })).not.toEqual(
      [],
    );
  });

  it("rejects non-objects", () => {
    expect(validateVideoWorkMessage(null)).not.toEqual([]);
  });
});

describe("isFinalVideoStatus", () => {
  it("treats only PENDING as non-final", () => {
    expect(isFinalVideoStatus("PENDING")).toBe(false);
    expect(isFinalVideoStatus("REJECTED")).toBe(true);
  });
});
