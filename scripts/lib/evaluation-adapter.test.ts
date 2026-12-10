import { describe, expect, it } from "vitest";
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
} from "../../src/lambdas/summarize-transcript/llm-client.ts";
import { CostTrackingLlmClient } from "./cost-tracking-llm-client.ts";
import {
  buildSummarizerConfig,
  parseTranscribeFile,
  runEvaluation,
  type EvaluationConfig,
} from "./evaluation-adapter.ts";

const MAP_MODEL = { id: "map-model", pricing: { inputPerMillion: 1, outputPerMillion: 5 } };
const REDUCE_MODEL = { id: "reduce-model", pricing: { inputPerMillion: 3, outputPerMillion: 15 } };
const CONFIG: EvaluationConfig = {
  name: "test",
  mapModel: MAP_MODEL,
  reduceModel: REDUCE_MODEL,
};

/** Transcripción sintética (sin contenido real): `count` oraciones de una palabra. */
function transcribeJson(count: number): string {
  const items = Array.from({ length: count }, (_, index) => [
    {
      type: "pronunciation",
      start_time: String(index * 10),
      alternatives: [{ content: `palabra${index}` }],
    },
    { type: "punctuation", alternatives: [{ content: "." }] },
  ]).flat();
  return JSON.stringify({ results: { items } });
}

class FakeLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];

  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(request);
    const isReduce = request.modelId === REDUCE_MODEL.id;
    return {
      text: isReduce ? "# Título\nCuerpo" : "- nota",
      usage: { inputTokens: 1_000, outputTokens: 100 },
      stopReason: "end_turn",
    };
  }
}

describe("parseTranscribeFile", () => {
  it("usa el parser de producción", () => {
    const segments = parseTranscribeFile(transcribeJson(2));
    expect(segments).toEqual([
      { startSeconds: 0, text: "palabra0." },
      { startSeconds: 10, text: "palabra1." },
    ]);
  });

  it("falla con JSON que no es de Transcribe", () => {
    expect(() => parseTranscribeFile("{}")).toThrow();
  });
});

describe("buildSummarizerConfig", () => {
  it("asigna los modelos de la configuración y los valores de producción", () => {
    const cfg = buildSummarizerConfig(CONFIG);
    expect(cfg.mapModelId).toBe("map-model");
    expect(cfg.reduceModelId).toBe("reduce-model");
    expect(cfg.mapConcurrency).toBe(3);
    expect(cfg.singlePassMaxTokens).toBe(6_000);
  });
});

describe("runEvaluation", () => {
  it("resume en una sola llamada con el modelo de consolidación", async () => {
    const llm = new FakeLlm();
    const result = await runEvaluation(parseTranscribeFile(transcribeJson(3)), CONFIG, llm);

    expect(llm.requests.map((request) => request.modelId)).toEqual(["reduce-model"]);
    expect(result.chunkCount).toBe(1);
    expect(result.markdown.startsWith("# ")).toBe(true);
    // 1000 in * 3 + 100 out * 15 = 4500 / 1e6
    expect(result.usage.costUsd).toBeCloseTo(0.0045);
  });

  it("usa map-reduce con costo por modelo cuando no cabe en una pasada", async () => {
    const llm = new FakeLlm();
    const segments = parseTranscribeFile(transcribeJson(40));
    const result = await runEvaluation(segments, CONFIG, llm, {
      singlePassMaxTokens: 50,
      chunkTargetTokens: 30,
      chunkOverlapTokens: 0,
    });

    const mapCalls = llm.requests.filter((request) => request.modelId === MAP_MODEL.id).length;
    const reduceCalls = llm.requests.filter((request) => request.modelId === REDUCE_MODEL.id);
    expect(result.chunkCount).toBeGreaterThan(1);
    expect(mapCalls).toBe(result.chunkCount);
    expect(reduceCalls).toHaveLength(1);

    const expectedCost = (mapCalls * (1_000 * 1 + 100 * 5) + (1_000 * 3 + 100 * 15)) / 1_000_000;
    expect(result.usage.costUsd).toBeCloseTo(expectedCost);
    expect(result.usage.inputTokens).toBe((mapCalls + 1) * 1_000);
  });

  it("mide la duración con el reloj inyectado", async () => {
    const ticks = [1_000, 4_500];
    const result = await runEvaluation(
      parseTranscribeFile(transcribeJson(1)),
      CONFIG,
      new FakeLlm(),
      undefined,
      () => ticks.shift() ?? 0,
    );
    expect(result.durationMs).toBe(3_500);
  });
});

describe("CostTrackingLlmClient", () => {
  it("rechaza modelos sin precio sin llamar al cliente interno", async () => {
    const inner = new FakeLlm();
    const tracker = new CostTrackingLlmClient(inner, new Map());
    await expect(
      tracker.complete({ modelId: "otro", systemPrompt: "s", userPrompt: "u", maxTokens: 1 }),
    ).rejects.toThrow("precio");
    expect(inner.requests).toHaveLength(0);
  });
});
