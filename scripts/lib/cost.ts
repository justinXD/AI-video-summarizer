/**
 * Cálculo de costo de Bedrock para la evaluación local de modelos. Funciones puras.
 */
import type { LlmUsage } from "../../src/lambdas/summarize-transcript/llm-client.ts";

const TOKENS_PER_MILLION = 1_000_000;

/** Precio en USD por millón de tokens. */
export interface ModelPricing {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

/** Consumo acumulado con su costo en USD. */
export interface CostedUsage extends LlmUsage {
  readonly costUsd: number;
}

export const ZERO_COSTED_USAGE: CostedUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

/**
 * Costo en USD de una llamada.
 *
 * @param usage Tokens de entrada y salida (enteros no negativos).
 * @param pricing Precio por millón de tokens.
 */
export function calculateCost(usage: LlmUsage, pricing: ModelPricing): number {
  return (
    (usage.inputTokens * pricing.inputPerMillion + usage.outputTokens * pricing.outputPerMillion) /
    TOKENS_PER_MILLION
  );
}

/** Suma dos consumos con costo. */
export function addCostedUsage(left: CostedUsage, right: CostedUsage): CostedUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costUsd: left.costUsd + right.costUsd,
  };
}
