import { describe, expect, it } from "vitest";
import { buildJobName, buildSummaryKey, SUMMARY_PREFIX } from "./naming.ts";

describe("buildJobName", () => {
  it("matches the required format and is deterministic", () => {
    const first = buildJobName("bucket", "a/b.mp4", "etag1");
    expect(first).toMatch(/^sum-[0-9a-f]{32}$/);
    expect(buildJobName("bucket", "a/b.mp4", "etag1")).toBe(first);
  });

  it("changes when any input changes", () => {
    const base = buildJobName("bucket", "a.mp4", "e");
    expect(buildJobName("other", "a.mp4", "e")).not.toBe(base);
    expect(buildJobName("bucket", "b.mp4", "e")).not.toBe(base);
    expect(buildJobName("bucket", "a.mp4", "f")).not.toBe(base);
  });

  it("rejects empty parameters", () => {
    expect(() => buildJobName("", "a.mp4", "e")).toThrow(RangeError);
    expect(() => buildJobName("b", "", "e")).toThrow(RangeError);
    expect(() => buildJobName("b", "a.mp4", "")).toThrow(RangeError);
  });
});

describe("buildSummaryKey", () => {
  it("replaces .mp4 with .md under summaries/", () => {
    expect(buildSummaryKey("seminars/talk 1.mp4")).toBe("summaries/seminars/talk 1.md");
  });

  it("handles the extension case-insensitively", () => {
    expect(buildSummaryKey("talk.MP4")).toBe("summaries/talk.md");
  });

  it("only strips the final extension", () => {
    expect(buildSummaryKey("a.mp4.mp4")).toBe("summaries/a.mp4.md");
  });

  it("uses the shared summaries prefix and maps distinct keys to distinct summaries", () => {
    expect(buildSummaryKey("a b.mp4").startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(buildSummaryKey("a b.mp4")).not.toBe(buildSummaryKey("a_b.mp4"));
  });

  it("rejects keys without .mp4 or without a name", () => {
    expect(() => buildSummaryKey("talk.mov")).toThrow(RangeError);
    expect(() => buildSummaryKey(".mp4")).toThrow(RangeError);
  });
});
