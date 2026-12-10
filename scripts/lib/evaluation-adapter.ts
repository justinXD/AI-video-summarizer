/**
 * Adaptador entre el script de evaluación y el código de producción de `SummarizeTranscript`.
 * Reutiliza `parseTranscript`, el chunker y `summarizeSegments`, de modo que lo evaluado es
 * exactamente lo que se despliega (prompts, fragmentación y reglas de una pasada vs map-reduce).
 */
import type { LlmClient } from "../../src/lambdas/summarize-transcript/llm-client.ts";
import {
  createDeadline,
  SUMMARIZER_DEFAULTS,
  summarizeSegments,
  type SummarizerConfig,
} from "../../src/lambdas/summarize-transcript/summarizer.ts";
import {
  parseTranscript,
  type TranscribeOutputJson,
  type TranscriptSegment,
} from "../../src/lambdas/summarize-transcript/transcript-parser.ts";
import type { CostedUsage, ModelPricing } from "./cost.ts";
import { CostTrackingLlmClient } from "./cost-tracking-llm-client.ts";

/** Valores de producción de `lib/config.ts` (CONFIG_DEFAULTS.summarizer). */
export const PRODUCTION_SINGLE_PASS_MAX_TOKENS = 6_000;
export const PRODUCTION_MAP_CONCURRENCY = 3;

/** Sin plazo de Lambda en local. */
const NO_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

export interface ModelSpec {
  readonly id: string;
  readonly pricing: ModelPricing;
}

export interface EvaluationConfig {
  readonly name: string;
  readonly mapModel: ModelSpec;
  readonly reduceModel: ModelSpec;
}

export interface ChunkingOptions {
  readonly singlePassMaxTokens: number;
  readonly chunkTargetTokens: number;
  readonly chunkOverlapTokens: number;
}

export const DEFAULT_CHUNKING: ChunkingOptions = {
  singlePassMaxTokens: PRODUCTION_SINGLE_PASS_MAX_TOKENS,
  chunkTargetTokens: SUMMARIZER_DEFAULTS.chunkTargetTokens,
  chunkOverlapTokens: SUMMARIZER_DEFAULTS.chunkOverlapTokens,
};

export interface EvaluationSummary {
  readonly markdown: string;
  readonly usage: CostedUsage;
  readonly chunkCount: number;
  readonly durationMs: number;
}

/**
 * Parsea el JSON de Transcribe con el parser de producción.
 *
 * @throws InvalidTranscriptError | EmptyTranscriptError | SyntaxError según el contenido.
 */
export function parseTranscribeFile(rawJson: string): TranscriptSegment[] {
  return parseTranscript(JSON.parse(rawJson) as TranscribeOutputJson);
}

/** Construye la `SummarizerConfig` de producción para una configuración de modelos. */
export function buildSummarizerConfig(
  config: EvaluationConfig,
  chunking: ChunkingOptions = DEFAULT_CHUNKING,
): SummarizerConfig {
  return {
    ...SUMMARIZER_DEFAULTS,
    ...chunking,
    mapConcurrency: PRODUCTION_MAP_CONCURRENCY,
    mapModelId: config.mapModel.id,
    reduceModelId: config.reduceModel.id,
    deadlineSafetyMs: 0,
  };
}

/** Precios por `modelId` de una configuración (mapa y consolidación pueden compartir modelo). */
export function pricingFor(config: EvaluationConfig): Map<string, ModelPricing> {
  return new Map([
    [config.mapModel.id, config.mapModel.pricing],
    [config.reduceModel.id, config.reduceModel.pricing],
  ]);
}

/**
 * Resume los segmentos con el pipeline de producción y mide tokens, costo y duración.
 *
 * @param llm Cliente real; se envuelve para medir el costo por modelo.
 * @throws Cualquier error de `summarizeSegments` (RangeError, ModelResponseError, ...).
 */
export async function runEvaluation(
  segments: readonly TranscriptSegment[],
  config: EvaluationConfig,
  llm: LlmClient,
  chunking: ChunkingOptions = DEFAULT_CHUNKING,
  now: () => number = Date.now,
): Promise<EvaluationSummary> {
  const tracker = new CostTrackingLlmClient(llm, pricingFor(config));
  const startedAt = now();
  const result = await summarizeSegments(
    segments,
    buildSummarizerConfig(config, chunking),
    tracker,
    createDeadline(() => NO_DEADLINE_MS),
  );
  return {
    markdown: result.markdown,
    usage: tracker.usage,
    chunkCount: result.chunkCount,
    durationMs: now() - startedAt,
  };
}
