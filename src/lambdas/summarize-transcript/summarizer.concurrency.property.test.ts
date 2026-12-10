import fc from "fast-check";
import { describe, it } from "vitest";
import type { TranscriptChunk } from "./chunker.ts";
import type { LlmClient, LlmRequest, LlmResponse } from "./llm-client.ts";
import { summarize, type Deadline, type SummarizerConfig } from "./summarizer.ts";

/**
 * Feature: video-seminar-summarizer, Property 7: Acotación de concurrencia
 *
 * **Validates: Requirements 5.5**
 */

const NEVER_EXPIRES: Deadline = {
  remainingMs: () => Number.MAX_SAFE_INTEGER,
  assertTimeFor: () => undefined,
};

const MAP_MODEL_ID = "map-model";

/** `LlmClient` falso que registra el máximo de llamadas `complete` simultáneas. */
class ConcurrencyProbeClient implements LlmClient {
  private inFlight = 0;
  private maxInFlightMapCalls = 0;
  private mapCalls = 0;

  private readonly delaysMs: readonly number[];
  constructor(delaysMs: readonly number[]) {
    this.delaysMs = delaysMs;
  }

  get maxObservedMapConcurrency(): number {
    return this.maxInFlightMapCalls;
  }

  get totalMapCalls(): number {
    return this.mapCalls;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const isMapCall = request.modelId === MAP_MODEL_ID;
    const delayMs = this.delaysMs[this.mapCalls % this.delaysMs.length];
    if (isMapCall) {
      this.mapCalls += 1;
    }
    this.inFlight += 1;
    if (isMapCall) {
      this.maxInFlightMapCalls = Math.max(this.maxInFlightMapCalls, this.inFlight);
    }
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    } finally {
      this.inFlight -= 1;
    }
    return {
      text: isMapCall ? "notas" : "# Resumen",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "end_turn",
    };
  }
}

function buildChunks(count: number): TranscriptChunk[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    startSeconds: index * 10,
    endSeconds: index * 10 + 9,
    text: `[00:${String(index).padStart(2, "0")}] texto ${index}`,
    tokensEstimate: 10,
  }));
}

function buildConfig(mapConcurrency: number, singlePassMaxTokens: number): SummarizerConfig {
  return {
    singlePassMaxTokens,
    chunkTargetTokens: 5_000,
    chunkOverlapTokens: 400,
    mapConcurrency,
    mapModelId: MAP_MODEL_ID,
    reduceModelId: "reduce-model",
    mapMaxOutputTokens: 2_000,
    reduceMaxOutputTokens: 6_000,
    deadlineSafetyMs: 0,
  };
}

describe("Property 7: Acotación de concurrencia", () => {
  it("nunca hay más de mapConcurrency llamadas simultáneas en la fase map", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 1, max: 10 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 10 }),
        async (chunkCount, mapConcurrency, delaysMs) => {
          const client = new ConcurrencyProbeClient(delaysMs);
          // singlePassMaxTokens = 0 fuerza la ruta map-reduce incluso con un solo fragmento.
          const result = await summarize(
            buildChunks(chunkCount),
            buildConfig(mapConcurrency, 0),
            client,
            NEVER_EXPIRES,
          );

          return (
            result.chunkCount === chunkCount &&
            client.totalMapCalls === chunkCount &&
            client.maxObservedMapConcurrency >= 1 &&
            client.maxObservedMapConcurrency <= mapConcurrency
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});
