import { describe, expect, it } from "vitest";
import { createMetricsEmitter, METRICS_NAMESPACE } from "./metrics.js";

function capture() {
  const lines: string[] = [];
  return {
    lines,
    emitter: createMetricsEmitter(
      (line) => lines.push(line),
      () => 1700000000000,
    ),
  };
}

describe("MetricsEmitter", () => {
  it("emite un registro EMF con dimensiones y valor", () => {
    const { lines, emitter } = capture();
    emitter.emit("Rejected", 1, { Reason: "too-large" });
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      _aws: {
        Timestamp: 1700000000000,
        CloudWatchMetrics: [
          {
            Namespace: METRICS_NAMESPACE,
            Dimensions: [["Reason"]],
            Metrics: [{ Name: "Rejected", Unit: "Count" }],
          },
        ],
      },
      Reason: "too-large",
      Rejected: 1,
    });
  });

  it("emite sin dimensiones usando un conjunto vacío", () => {
    const { lines, emitter } = capture();
    emitter.emit("BatchCheckExhausted");
    const parsed = JSON.parse(lines[0] ?? "");
    expect(parsed._aws.CloudWatchMetrics[0].Dimensions).toEqual([[]]);
    expect(parsed.BatchCheckExhausted).toBe(1);
  });

  it("rechaza valores inválidos y dimensiones con texto libre", () => {
    const { lines, emitter } = capture();
    expect(() => emitter.emit("PendingWork", -1)).toThrow(RangeError);
    expect(() => emitter.emit("PendingWork", Number.NaN)).toThrow(RangeError);
    expect(() => emitter.emit("Skipped", 1, { Reason: "clave/con espacios.mp4" })).toThrow(
      TypeError,
    );
    expect(lines).toHaveLength(0);
  });
});
