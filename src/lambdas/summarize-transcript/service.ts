/** Caso de uso de resumen: valida el mensaje, lee la transcripción, genera el resumen y lo escribe. */

import { InvalidMessageError } from "../../shared/errors.ts";
import {
  validateVideoWorkMessage,
  type VideoWorkMessage,
} from "../../shared/video-work-message.ts";
import { estimateTokens } from "./chunker.ts";
import type { LlmClient } from "./llm-client.ts";
import { formatSummaryDocument, type SummaryMetadata } from "./summary-formatter.ts";
import type { SummaryWriter } from "./summary-writer.ts";
import { summarizeSegments, type Deadline, type SummarizerConfig } from "./summarizer.ts";
import { parseTranscript } from "./transcript-parser.ts";
import type { TranscriptStore } from "./transcript-store.ts";

/** Entrada de la Lambda (la entrega la máquina de estados). */
export interface SummarizeInput {
  readonly video: VideoWorkMessage;
  /** `transcripts/<jobName>.json` */
  readonly transcriptKey: string;
}

/** Salida del servicio, usada por la máquina de estados. No contiene contenido del resumen. */
export interface SummarizeOutput {
  readonly summaryKey: string;
  /** `true` si el resumen ya existía y no se sobrescribió. */
  readonly alreadyExisted: boolean;
  readonly stats: {
    readonly transcriptTokensEstimate: number;
    readonly chunkCount: number;
    readonly bedrockInputTokens: number;
    readonly bedrockOutputTokens: number;
    readonly durationMs: number;
  };
}

/** Dependencias inyectadas del servicio. */
export interface SummarizeDeps {
  readonly transcripts: TranscriptStore;
  readonly writer: SummaryWriter;
  readonly llm: LlmClient;
  readonly deadline: Deadline;
  readonly config: SummarizerConfig;
  /** Reloj inyectable (ms desde epoch). */
  readonly now?: () => number;
}

const TRANSCRIPT_PREFIX = "transcripts/";

function expectedTranscriptKey(jobName: string): string {
  return `${TRANSCRIPT_PREFIX}${jobName}.json`;
}

function assertValidInput(input: SummarizeInput): void {
  const issues = validateVideoWorkMessage(input?.video);
  if (issues.length > 0) {
    throw new InvalidMessageError(`Invalid video message: ${issues.join("; ")}`);
  }
  // Evita leer objetos arbitrarios del bucket intermedio.
  if (input.transcriptKey !== expectedTranscriptKey(input.video.jobName)) {
    throw new InvalidMessageError("transcriptKey does not match the job name");
  }
}

/**
 * Lee la transcripción, la resume y guarda el Markdown de forma idempotente.
 *
 * La escritura es el último paso: cualquier fallo anterior (transcripción vacía,
 * plazo agotado, error del modelo) termina sin escribir nada en el bucket de resúmenes.
 *
 * @throws InvalidMessageError si la entrada no cumple el contrato.
 * @throws EmptyTranscriptError si la transcripción no tiene palabras.
 * @throws InvalidTranscriptError si la transcripción no se puede interpretar.
 * @throws DeadlineExceededError si el tiempo restante no alcanza para otra llamada al modelo.
 * @throws ThrottledError | ModelResponseError por fallos de Bedrock.
 */
export async function summarizeTranscript(
  input: SummarizeInput,
  deps: SummarizeDeps,
): Promise<SummarizeOutput> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  assertValidInput(input);

  const transcript = await deps.transcripts.read(input.transcriptKey);
  const segments = parseTranscript(transcript);
  const transcriptTokensEstimate = estimateTokens(segments.map((s) => s.text).join("\n"));

  const result = await summarizeSegments(segments, deps.config, deps.llm, deps.deadline);

  const metadata: SummaryMetadata = {
    sourceKey: input.video.key,
    jobName: input.video.jobName,
    batchId: input.video.batchId,
    generatedAt: new Date(now()).toISOString(),
  };
  const document = formatSummaryDocument(result.markdown, metadata);
  const written = await deps.writer.writeIfAbsent(input.video.summaryKey, document, metadata);

  return {
    summaryKey: input.video.summaryKey,
    alreadyExisted: !written,
    stats: {
      transcriptTokensEstimate,
      chunkCount: result.chunkCount,
      bedrockInputTokens: result.usage.inputTokens,
      bedrockOutputTokens: result.usage.outputTokens,
      durationMs: now() - startedAt,
    },
  };
}
