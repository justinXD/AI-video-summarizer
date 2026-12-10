/**
 * Punto de entrada de la Lambda `summarize-transcript`: lee la configuración del entorno, arma
 * las dependencias y delega en el servicio. Sin lógica de negocio.
 */

import type { Context } from "aws-lambda";
import { CONFIG_DEFAULTS } from "../../../lib/config.ts";
import { getBedrockRuntimeClient, getS3Client } from "../../shared/aws-clients.ts";
import { ConfigValidationError } from "../../shared/errors.ts";
import { createLogger, toErrorName } from "../../shared/logger.ts";
import { AnthropicMessagesClient } from "./anthropic-messages-client.ts";
import { summarizeTranscript, type SummarizeInput, type SummarizeOutput } from "./service.ts";
import { createDeadline, SUMMARIZER_DEFAULTS, type SummarizerConfig } from "./summarizer.ts";
import { S3SummaryWriter } from "./summary-writer.ts";
import { S3TranscriptStore } from "./transcript-store.ts";

const logger = createLogger("SummarizeTranscript");

/** Variables de entorno que define la infraestructura (tarea 10.4). */
export const ENV = {
  transcriptsBucket: "TRANSCRIPTS_BUCKET",
  summariesBucket: "SUMMARIES_BUCKET",
  mapModelId: "MAP_MODEL_ID",
  reduceModelId: "REDUCE_MODEL_ID",
  mapConcurrency: "MAP_CONCURRENCY",
  singlePassMaxTokens: "SINGLE_PASS_MAX_TOKENS",
  deadlineSafetyMs: "DEADLINE_SAFETY_MS",
  mapMaxOutputTokens: "MAP_MAX_OUTPUT_TOKENS",
  reduceMaxOutputTokens: "REDUCE_MAX_OUTPUT_TOKENS",
} as const;

/** Variables de entorno requeridas por el handler, ya validadas. */
export interface HandlerEnvironment {
  readonly transcriptsBucket: string;
  readonly summariesBucket: string;
  readonly summarizer: SummarizerConfig;
}

type Env = Readonly<Record<string, string | undefined>>;

function requireString(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigValidationError([`${name} is required`]);
  }
  return value;
}

function optionalPositiveInt(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new ConfigValidationError([`${name} must be a positive integer`]);
  }
  return Number(raw);
}

/**
 * Lee la configuración desde variables de entorno; los valores omitidos usan los
 * valores por defecto de `lib/config.ts`.
 *
 * @throws ConfigValidationError si falta un bucket o un número es inválido.
 */
export function loadEnvironment(env: Env): HandlerEnvironment {
  return {
    transcriptsBucket: requireString(env, ENV.transcriptsBucket),
    summariesBucket: requireString(env, ENV.summariesBucket),
    summarizer: {
      ...SUMMARIZER_DEFAULTS,
      singlePassMaxTokens: optionalPositiveInt(
        env,
        ENV.singlePassMaxTokens,
        CONFIG_DEFAULTS.singlePassMaxTokens,
      ),
      mapConcurrency: optionalPositiveInt(env, ENV.mapConcurrency, CONFIG_DEFAULTS.mapConcurrency),
      deadlineSafetyMs: optionalPositiveInt(
        env,
        ENV.deadlineSafetyMs,
        CONFIG_DEFAULTS.deadlineSafetyMs,
      ),
      mapModelId: env[ENV.mapModelId]?.trim() || CONFIG_DEFAULTS.mapModelId,
      reduceModelId: env[ENV.reduceModelId]?.trim() || CONFIG_DEFAULTS.reduceModelId,
      mapMaxOutputTokens: optionalPositiveInt(
        env,
        ENV.mapMaxOutputTokens,
        CONFIG_DEFAULTS.mapMaxOutputTokens,
      ),
      reduceMaxOutputTokens: optionalPositiveInt(
        env,
        ENV.reduceMaxOutputTokens,
        CONFIG_DEFAULTS.reduceMaxOutputTokens,
      ),
    },
  };
}

/**
 * Punto de entrada de la Lambda. Los errores se propagan (con su `name` tipado) para que
 * la máquina de estados decida reintento o fallo; los logs solo llevan claves y contadores.
 */
export async function handler(input: SummarizeInput, context: Context): Promise<SummarizeOutput> {
  const jobName = typeof input?.video?.jobName === "string" ? input.video.jobName : "unknown";
  try {
    const environment = loadEnvironment(process.env);
    const output = await summarizeTranscript(input, {
      transcripts: new S3TranscriptStore(getS3Client(), environment.transcriptsBucket),
      writer: new S3SummaryWriter(getS3Client(), environment.summariesBucket),
      llm: new AnthropicMessagesClient(getBedrockRuntimeClient()),
      deadline: createDeadline(() => context.getRemainingTimeInMillis()),
      config: environment.summarizer,
    });
    logger.info("summary_completed", {
      keys: { jobName },
      counts: {
        alreadyExisted: output.alreadyExisted ? 1 : 0,
        chunkCount: output.stats.chunkCount,
        transcriptTokensEstimate: output.stats.transcriptTokensEstimate,
        bedrockInputTokens: output.stats.bedrockInputTokens,
        bedrockOutputTokens: output.stats.bedrockOutputTokens,
      },
      durationsMs: { total: output.stats.durationMs },
    });
    return output;
  } catch (error) {
    logger.error("summary_failed", { keys: { jobName }, errorName: toErrorName(error) });
    throw error;
  }
}
