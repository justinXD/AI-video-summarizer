/**
 * Evaluación local y a ciegas de modelos de Bedrock para el resumen de seminarios (T-EVAL).
 *
 * Toma una transcripción de Amazon Transcribe (JSON) y ejecuta el código de producción de
 * `SummarizeTranscript` (transcript-parser, chunker, summarizeSegments y AnthropicMessagesClient,
 * sin copias) con distintas combinaciones de modelos, y guarda un resumen Markdown por corrida con etiquetas neutras (A.md, B.md, ...).
 *
 * Uso:
 *   AWS_PROFILE=<PERFIL_LOCAL> npx tsx scripts/evaluate-models.ts \
 *     --transcript evaluation/transcripts/<video>.json \
 *     --config haiku-both,sonnet-both,haiku-map+sonnet-reduce \
 *     --runs 1 --out evaluation/out
 *
 * Seguridad:
 * - Credenciales solo por la cadena estándar del SDK (perfil local o SSO).
 * - Nunca se imprime contenido de la transcripción ni de los resúmenes; solo etiquetas, tokens y costos.
 * - El contenido de la transcripción se trata como datos, no como instrucciones (ver prompts).
 * - `evaluation/` está en .gitignore porque contiene contenido sensible.
 */
import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { AnthropicMessagesClient } from "../src/lambdas/summarize-transcript/anthropic-messages-client.ts";
import {
  DEFAULT_CHUNKING,
  parseTranscribeFile,
  runEvaluation,
  type ChunkingOptions,
  type EvaluationConfig,
  type ModelSpec,
} from "./lib/evaluation-adapter.ts";
import type { ModelPricing } from "./lib/cost.ts";

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const AWS_REGION = "us-east-1";
const SDK_MAX_ATTEMPTS = 8;
const MAX_RUN_LABELS = 26;

const DEFAULT_CONFIGS = ["haiku-both", "sonnet-both", "haiku-map+sonnet-reduce"];
const DEFAULT_OUT_DIR = "evaluation/out";

/**
 * IDs de perfil de inferencia `us.`. Deben coincidir con los de producción (contexto de CDK
 * `mapModelId` / `reduceModelId`). Verificar con:
 *   aws bedrock list-inference-profiles --region us-east-1
 * y sobrescribir con las variables de entorno si difieren.
 */
const HAIKU_MODEL_ID = process.env.HAIKU_MODEL_ID ?? "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const SONNET_MODEL_ID = process.env.SONNET_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";

/** Precios en USD por millón de tokens (verificar contra la tarifa vigente de Bedrock). */
const HAIKU_PRICING: ModelPricing = { inputPerMillion: 1, outputPerMillion: 5 };
const SONNET_PRICING: ModelPricing = { inputPerMillion: 3, outputPerMillion: 15 };

interface CliArguments {
  readonly transcriptPath: string;
  readonly configs: readonly EvaluationConfig[];
  readonly runs: number;
  readonly outDir: string;
  readonly chunking: ChunkingOptions;
}

interface PlannedRun {
  readonly config: EvaluationConfig;
  readonly run: number;
}

// ---------------------------------------------------------------------------
// Configuración y argumentos
// ---------------------------------------------------------------------------

function buildAvailableConfigs(): ReadonlyMap<string, EvaluationConfig> {
  const haiku: ModelSpec = { id: HAIKU_MODEL_ID, pricing: HAIKU_PRICING };
  const sonnet: ModelSpec = { id: SONNET_MODEL_ID, pricing: SONNET_PRICING };
  const configs: EvaluationConfig[] = [
    { name: "haiku-both", mapModel: haiku, reduceModel: haiku },
    { name: "sonnet-both", mapModel: sonnet, reduceModel: sonnet },
    { name: "haiku-map+sonnet-reduce", mapModel: haiku, reduceModel: sonnet },
  ];
  return new Map(configs.map((config) => [config.name, config]));
}

function parsePositiveInteger(value: string, optionName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--${optionName} debe ser un entero positivo.`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string, optionName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--${optionName} debe ser un entero no negativo.`);
  }
  return parsed;
}

function parseCliArguments(argv: readonly string[]): CliArguments {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      transcript: { type: "string" },
      config: { type: "string", default: DEFAULT_CONFIGS.join(",") },
      runs: { type: "string", default: "1" },
      out: { type: "string", default: DEFAULT_OUT_DIR },
      "single-pass-tokens": {
        type: "string",
        default: String(DEFAULT_CHUNKING.singlePassMaxTokens),
      },
      "chunk-tokens": { type: "string", default: String(DEFAULT_CHUNKING.chunkTargetTokens) },
      "overlap-tokens": { type: "string", default: String(DEFAULT_CHUNKING.chunkOverlapTokens) },
    },
    strict: true,
  });

  if (!values.transcript) {
    throw new Error("Falta --transcript <ruta al JSON de Transcribe>.");
  }

  const available = buildAvailableConfigs();
  const configs = (values.config ?? "").split(",").map((name) => {
    const config = available.get(name.trim());
    if (!config) {
      throw new Error(
        `Configuración desconocida. Disponibles: ${[...available.keys()].join(", ")}.`,
      );
    }
    return config;
  });

  const runs = parsePositiveInteger(values.runs ?? "1", "runs");
  if (configs.length * runs > MAX_RUN_LABELS) {
    throw new Error(
      `El total de corridas (configuraciones x runs) no puede superar ${MAX_RUN_LABELS}.`,
    );
  }

  return {
    transcriptPath: resolve(values.transcript),
    configs,
    runs,
    outDir: resolve(values.out ?? DEFAULT_OUT_DIR),
    chunking: {
      singlePassMaxTokens: parsePositiveInteger(
        values["single-pass-tokens"] ?? "",
        "single-pass-tokens",
      ),
      chunkTargetTokens: parsePositiveInteger(values["chunk-tokens"] ?? "", "chunk-tokens"),
      chunkOverlapTokens: parseNonNegativeInteger(values["overlap-tokens"] ?? "", "overlap-tokens"),
    },
  };
}

// ---------------------------------------------------------------------------
// Ejecución y salidas a ciegas
// ---------------------------------------------------------------------------

/** Devuelve las etiquetas A, B, C... en orden aleatorio (Fisher-Yates con RNG criptográfico). */
function shuffledLabels(count: number): string[] {
  const labels = Array.from({ length: count }, (_, index) =>
    String.fromCharCode("A".charCodeAt(0) + index),
  );
  for (let i = labels.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [labels[i], labels[j]] = [labels[j], labels[i]];
  }
  return labels;
}

async function main(): Promise<void> {
  const args = parseCliArguments(process.argv.slice(2));

  const segments = parseTranscribeFile(await readFile(args.transcriptPath, "utf8"));
  console.log(`Segmentos: ${segments.length}.`);

  const plan: PlannedRun[] = args.configs.flatMap((config) =>
    Array.from({ length: args.runs }, (_, index) => ({ config, run: index + 1 })),
  );
  const labels = shuffledLabels(plan.length);
  // El SDK reintenta (maxAttempts); AnthropicMessagesClient añade su propio backoff ante throttling.
  const llm = new AnthropicMessagesClient(
    new BedrockRuntimeClient({ region: AWS_REGION, maxAttempts: SDK_MAX_ATTEMPTS }),
  );

  await mkdir(args.outDir, { recursive: true });
  const key: Record<string, unknown> = {};
  const usageByLabel: Record<string, unknown> = {};
  let totalCostUsd = 0;

  for (const [index, { config, run }] of plan.entries()) {
    const label = labels[index];
    console.log(`Corrida ${index + 1}/${plan.length} -> ${label}.md`);
    const result = await runEvaluation(segments, config, llm, args.chunking);

    await writeFile(join(args.outDir, `${label}.md`), result.markdown, "utf8");
    key[label] = {
      config: config.name,
      run,
      mapModelId: config.mapModel.id,
      reduceModelId: config.reduceModel.id,
    };
    usageByLabel[label] = {
      chunks: result.chunkCount,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      durationSeconds: Math.round(result.durationMs / 1000),
      costUsd: Number(result.usage.costUsd.toFixed(4)),
    };
    totalCostUsd += result.usage.costUsd;
  }

  await writeFile(join(args.outDir, "key.json"), JSON.stringify(key, null, 2), "utf8");
  await writeFile(join(args.outDir, "usage.json"), JSON.stringify(usageByLabel, null, 2), "utf8");

  console.log(`Costo total de Bedrock: $${totalCostUsd.toFixed(2)}.`);
  console.log(
    "Puntúa los resúmenes antes de abrir key.json y usage.json (revelan el modelo de cada etiqueta).",
  );
}

main().catch((error: unknown) => {
  // Solo el mensaje: nunca el contenido de la transcripción ni trazas con datos.
  console.error(`Error: ${error instanceof Error ? error.message : "fallo desconocido"}`);
  process.exitCode = 1;
});
