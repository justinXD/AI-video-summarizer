import { describe, expect, it } from "vitest";
import { addCostedUsage, calculateCost, ZERO_COSTED_USAGE } from "./cost.ts";

const PRICING = { inputPerMillion: 3, outputPerMillion: 15 };

describe("calculateCost", () => {
  it("aplica el precio por millón a entrada y salida", () => {
    expect(calculateCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, PRICING)).toBe(18);
    expect(calculateCost({ inputTokens: 500_000, outputTokens: 0 }, PRICING)).toBeCloseTo(1.5);
  });

  it("devuelve 0 sin tokens", () => {
    expect(calculateCost({ inputTokens: 0, outputTokens: 0 }, PRICING)).toBe(0);
  });
});

describe("addCostedUsage", () => {
  it("suma tokens y costo", () => {
    const total = addCostedUsage(
      { inputTokens: 1, outputTokens: 2, costUsd: 0.5 },
      { inputTokens: 10, outputTokens: 20, costUsd: 0.25 },
    );
    expect(total).toEqual({ inputTokens: 11, outputTokens: 22, costUsd: 0.75 });
  });

  it("tiene a ZERO_COSTED_USAGE como elemento neutro", () => {
    const usage = { inputTokens: 4, outputTokens: 5, costUsd: 1 };
    expect(addCostedUsage(ZERO_COSTED_USAGE, usage)).toEqual(usage);
  });
});
