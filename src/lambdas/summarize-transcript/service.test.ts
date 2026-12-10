import { type PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import {
  DeadlineExceededError,
  EmptyTranscriptError,
  InvalidMessageError,
  ModelResponseError,
} from "../../shared/errors.ts";
import {
  VIDEO_WORK_MESSAGE_SCHEMA_VERSION,
  type VideoWorkMessage,
} from "../../shared/video-work-message.ts";
import type { LlmClient, LlmRequest, LlmResponse } from "./llm-client.ts";
import { summarizeTranscript, type SummarizeDeps, type SummarizeInput } from "./service.ts";
import { createDeadline, type SummarizerConfig } from "./summarizer.ts";
import type { TranscribeOutputJson } from "./transcript-parser.ts";
import type { TranscriptStore } from "./transcript-store.ts";
import { S3SummaryWriter } from "./summary-writer.ts";

const video: VideoWorkMessage = {
  schemaVersion: VIDEO_WORK_MESSAGE_SCHEMA_VERSION,
  batchId: "b-20250101T000000Z-abcd",
  bucket: "source-bucket",
  key: "seminarios/charla.mp4",
  etag: "etag-1",
  sizeBytes: 1_000,
  jobName: "sum-0123456789abcdef0123456789abcdef",
  summaryKey: "summaries/seminarios/charla.md",
  submittedAt: "2025-01-01T00:00:00.000Z",
};

const input: SummarizeInput = {
  video,
  transcriptKey: `transcripts/${video.jobName}.json`,
};

const config: SummarizerConfig = {
  singlePassMaxTokens: 10_000,
  chunkTargetTokens: 1_000,
  chunkOverlapTokens: 50,
  mapConcurrency: 2,
  mapModelId: "us.map-model",
  reduceModelId: "us.reduce-model",
  mapMaxOutputTokens: 200,
  reduceMaxOutputTokens: 600,
  deadlineSafetyMs: 5_000,
};

const FULL_SUMMARY = [
  "# Seminario de prueba",
  "## Resumen ejecutivo",
  "Texto.",
  "## Temas tratados",
  "### Tema (00:00–01:00)",
  "## Datos, cifras y definiciones clave",
  "## Decisiones, conclusiones y recomendaciones",
  "## Preguntas y respuestas",
  "## Puntos pendientes o acciones",
].join("\n\n");

const word = (content: string, start: number) => ({
  type: "pronunciation",
  start_time: String(start),
  alternatives: [{ content }],
});

const transcriptWithWords: TranscribeOutputJson = {
  results: { items: [word("Hola", 0), word("mundo", 1), word("seminario", 2)] },
};

const emptyTranscript: TranscribeOutputJson = { results: { items: [] } };

class FakeLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(request);
    return {
      text: FULL_SUMMARY,
      usage: { inputTokens: 10, outputTokens: 4 },
      stopReason: "end_turn",
    };
  }
}

class FakeTranscripts implements TranscriptStore {
  readonly reads: string[] = [];
  private readonly content: TranscribeOutputJson;
  constructor(content: TranscribeOutputJson) {
    this.content = content;
  }
  async read(key: string): Promise<TranscribeOutputJson> {
    this.reads.push(key);
    return this.content;
  }
}

/** S3 falso que registra cada PutObject; `putBehavior` permite simular un 412. */
function fakeS3(putBehavior: () => unknown = () => ({})) {
  const puts: Array<{ Bucket?: string; Key?: string; Body?: unknown; IfNoneMatch?: string }> = [];
  const s3 = {
    send: async (command: PutObjectCommand) => {
      puts.push(command.input);
      return putBehavior();
    },
  } as unknown as Pick<S3Client, "send">;
  return { s3, puts };
}

const preconditionFailed = (): never => {
  throw Object.assign(new Error("precondition"), {
    name: "PreconditionFailed",
    $metadata: { httpStatusCode: 412 },
  });
};

function buildDeps(options: {
  transcript?: TranscribeOutputJson;
  remainingMs?: number;
  putBehavior?: () => unknown;
}) {
  const { s3, puts } = fakeS3(options.putBehavior);
  const llm = new FakeLlm();
  const transcripts = new FakeTranscripts(options.transcript ?? transcriptWithWords);
  const deps: SummarizeDeps = {
    transcripts,
    writer: new S3SummaryWriter(s3, "summaries-bucket"),
    llm,
    deadline: createDeadline(() => options.remainingMs ?? 900_000),
    config,
    now: () => Date.parse("2025-01-01T00:00:00.000Z"),
  };
  return { deps, puts, llm, transcripts };
}

describe("summarizeTranscript: escritura y alreadyExisted", () => {
  it("escribe una vez con IfNoneMatch '*' y devuelve alreadyExisted=false", async () => {
    const { deps, puts } = buildDeps({});

    const output = await summarizeTranscript(input, deps);

    expect(output.alreadyExisted).toBe(false);
    expect(output.summaryKey).toBe(video.summaryKey);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      Bucket: "summaries-bucket",
      Key: video.summaryKey,
      IfNoneMatch: "*",
    });
  });

  it("devuelve alreadyExisted=true cuando S3 responde 412, sin lanzar error", async () => {
    const { deps, puts } = buildDeps({ putBehavior: preconditionFailed });

    const output = await summarizeTranscript(input, deps);

    expect(output.alreadyExisted).toBe(true);
    expect(output.summaryKey).toBe(video.summaryKey);
    expect(puts).toHaveLength(1);
  });

  it("informa estadísticas del modelo y la duración", async () => {
    const { deps } = buildDeps({});

    const { stats } = await summarizeTranscript(input, deps);

    expect(stats).toMatchObject({
      chunkCount: 1,
      bedrockInputTokens: 10,
      bedrockOutputTokens: 4,
      durationMs: 0,
    });
    expect(stats.transcriptTokensEstimate).toBeGreaterThan(0);
  });
});

describe("summarizeTranscript: estructura del Markdown escrito", () => {
  it("escribe front matter de origen seguido de las secciones del resumen en orden", async () => {
    const { deps, puts } = buildDeps({});

    await summarizeTranscript(input, deps);

    const body = String(puts[0]!.Body);
    expect(body.startsWith("---\n")).toBe(true);
    expect(body).toContain(`source: "${video.key}"`);
    expect(body).toContain(`jobName: "${video.jobName}"`);
    expect(body).toContain(`batchId: "${video.batchId}"`);
    expect(body).toContain('generatedAt: "2025-01-01T00:00:00.000Z"');
    expect(body).not.toMatch(/source-bucket|etag-1/);

    const headings = [
      "\n# Seminario de prueba",
      "\n## Resumen ejecutivo",
      "\n## Temas tratados",
      "\n## Datos, cifras y definiciones clave",
      "\n## Decisiones, conclusiones y recomendaciones",
      "\n## Preguntas y respuestas",
      "\n## Puntos pendientes o acciones",
    ];
    const positions = headings.map((heading) => body.indexOf(heading));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(body.endsWith("\n")).toBe(true);
  });
});

describe("summarizeTranscript: transcripción vacía", () => {
  it("lanza EmptyTranscriptError sin llamar al modelo ni escribir", async () => {
    const { deps, puts, llm } = buildDeps({ transcript: emptyTranscript });

    await expect(summarizeTranscript(input, deps)).rejects.toThrow(EmptyTranscriptError);

    expect(llm.requests).toHaveLength(0);
    expect(puts).toHaveLength(0);
  });

  it("trata una transcripción solo con puntuación como vacía", async () => {
    const punctuationOnly: TranscribeOutputJson = {
      results: { items: [{ type: "punctuation", alternatives: [{ content: "." }] }] },
    };
    const { deps, puts } = buildDeps({ transcript: punctuationOnly });

    await expect(summarizeTranscript(input, deps)).rejects.toThrow(EmptyTranscriptError);
    expect(puts).toHaveLength(0);
  });
});

describe("summarizeTranscript: plazo agotado", () => {
  it("lanza DeadlineExceededError y no deja objeto en el destino", async () => {
    const { deps, puts, llm } = buildDeps({ remainingMs: config.deadlineSafetyMs - 1 });

    await expect(summarizeTranscript(input, deps)).rejects.toThrow(DeadlineExceededError);

    expect(llm.requests).toHaveLength(0);
    expect(puts).toHaveLength(0);
  });

  it("no escribe si el modelo falla tras haber empezado", async () => {
    const { deps, puts } = buildDeps({});
    const failingLlm: LlmClient = {
      complete: async () => {
        throw new ModelResponseError("blocked");
      },
    };

    await expect(summarizeTranscript(input, { ...deps, llm: failingLlm })).rejects.toThrow(
      ModelResponseError,
    );
    expect(puts).toHaveLength(0);
  });
});

describe("summarizeTranscript: validación de entrada", () => {
  const rejects = async (candidate: SummarizeInput) => {
    const { deps, puts, transcripts, llm } = buildDeps({});
    await expect(summarizeTranscript(candidate, deps)).rejects.toThrow(InvalidMessageError);
    expect(transcripts.reads).toHaveLength(0);
    expect(llm.requests).toHaveLength(0);
    expect(puts).toHaveLength(0);
  };

  it.each([
    ["otro prefijo", "other/sum-0123456789abcdef0123456789abcdef.json"],
    ["otro jobName", "transcripts/sum-ffffffffffffffffffffffffffffffff.json"],
    ["recorrido de ruta", "transcripts/../secrets/x.json"],
    ["sin extensión", `transcripts/${video.jobName}`],
    ["vacía", ""],
  ])("rechaza un transcriptKey con %s sin leer nada", async (_label, transcriptKey) => {
    await rejects({ video, transcriptKey });
  });

  it("rechaza un mensaje de video inválido", async () => {
    await rejects({
      video: { ...video, summaryKey: "summaries/otro.md" },
      transcriptKey: input.transcriptKey,
    });
  });

  it("rechaza una entrada sin video", async () => {
    await rejects({ transcriptKey: input.transcriptKey } as unknown as SummarizeInput);
  });

  it("lee exactamente la clave esperada cuando es válida", async () => {
    const { deps, transcripts } = buildDeps({});
    await summarizeTranscript(input, deps);
    expect(transcripts.reads).toEqual([`transcripts/${video.jobName}.json`]);
  });
});
