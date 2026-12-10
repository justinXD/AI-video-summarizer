/**
 * Adaptador de la Anthropic Messages API en Amazon Bedrock (sin streaming) para el puerto `LlmClient`.
 *
 * - Usa `InvokeModelCommand` sobre el endpoint `bedrock-runtime` con cuerpo Messages API
 *   (`anthropic_version: "bedrock-2023-05-31"`). Se eligió `bedrock-runtime` y no `bedrock-mantle`
 *   porque conserva IAM/SigV4, la acción `bedrock:InvokeModel` y la política mínima de
 *   `lib/bedrock-policy.ts`, sin API keys ni secretos, y mantiene el perfil `us.` (Req. 11.3, 11.4).
 * - El `modelId` de la solicitud es el perfil de inferencia `us.` configurado (Req. 5.1, 5.2).
 * - Ante limitación de tasa reintenta con backoff exponencial y jitter completo; al agotar
 *   los intentos lanza `ThrottledError`, que Step Functions vuelve a reintentar (Req. 5.9).
 * - Respuestas vacías, malformadas o rechazadas (`refusal`) se traducen a `ModelResponseError`.
 * - Los mensajes de error no incluyen prompts ni texto del modelo.
 */
import { InvokeModelCommand, type BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { ModelResponseError, ThrottledError } from "../../shared/errors.ts";
import type { LlmClient, LlmRequest, LlmResponse } from "./llm-client.ts";

/** Versión de la Messages API requerida por Bedrock para modelos Anthropic. */
export const ANTHROPIC_VERSION = "bedrock-2023-05-31";
/** Temperatura por defecto de las invocaciones al modelo (baja, para resúmenes estables). */
export const DEFAULT_TEMPERATURE = 0.2;
/** Intentos máximos por invocación ante limitación de tasa. */
export const DEFAULT_MAX_ATTEMPTS = 4;
/** Espera base, en milisegundos, del retroceso exponencial. */
export const DEFAULT_BASE_DELAY_MS = 1_000;
/** Espera máxima, en milisegundos, entre reintentos. */
export const DEFAULT_MAX_DELAY_MS = 20_000;

const CONTENT_TYPE_JSON = "application/json";
/** Motivos de parada en los que el proveedor no entregó contenido utilizable. */
const BLOCKED_STOP_REASONS: ReadonlySet<string> = new Set(["refusal", "guardrail_intervened"]);
const THROTTLING_ERROR_NAMES: ReadonlySet<string> = new Set([
  "ThrottlingException",
  "TooManyRequestsException",
]);
const HTTP_TOO_MANY_REQUESTS = 429;

/** Opciones de reintento de `AnthropicMessagesClient`; todas son opcionales. */
export interface AnthropicMessagesOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Espera inyectable para pruebas. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Fuente de aleatoriedad en [0, 1) para el jitter; inyectable para pruebas. */
  readonly random?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Indica si el error del SDK corresponde a limitación de tasa. */
export function isThrottlingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (THROTTLING_ERROR_NAMES.has(error.name)) return true;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return status === HTTP_TOO_MANY_REQUESTS;
}

/**
 * Adaptador de `LlmClient` sobre la Messages API de Anthropic en Bedrock, con reintentos con jitter ante limitación de tasa.
 * @throws {ThrottledError} cuando se agotan los intentos por limitación de tasa.
 * @throws {ModelResponseError} cuando la respuesta está bloqueada, vacía o malformada.
 */
export class AnthropicMessagesClient implements LlmClient {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  private readonly client: Pick<BedrockRuntimeClient, "send">;
  /**
   * @param client Cliente de Bedrock Runtime (solo se usa `send`).
   * @param options Opciones de reintento.
   * @throws {RangeError} si `maxAttempts` no es un entero mayor o igual que 1.
   */
  constructor(client: Pick<BedrockRuntimeClient, "send">, options: AnthropicMessagesOptions = {}) {
    this.client = client;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new RangeError("maxAttempts must be an integer >= 1");
    }
  }

  /**
   * Invoca el modelo y normaliza la respuesta.
   * @param request Petición con prompt, modelo y límite de tokens de salida.
   * @returns Texto generado, uso de tokens y motivo de parada.
   * @throws {ThrottledError | ModelResponseError} según el fallo; otros errores del SDK se propagan.
   */
  async complete(request: LlmRequest): Promise<LlmResponse> {
    const body = await this.sendWithRetry(request);
    return toLlmResponse(body);
  }

  private async sendWithRetry(request: LlmRequest): Promise<Uint8Array> {
    const command = new InvokeModelCommand({
      modelId: request.modelId,
      contentType: CONTENT_TYPE_JSON,
      accept: CONTENT_TYPE_JSON,
      body: serializeRequest(request),
    });

    for (let attempt = 1; ; attempt++) {
      try {
        const output = await this.client.send(command);
        return output.body;
      } catch (error) {
        if (!isThrottlingError(error)) throw error;
        if (attempt >= this.maxAttempts) {
          throw new ThrottledError(`Bedrock throttled the request after ${attempt} attempts`, {
            cause: error,
          });
        }
        await this.sleep(this.backoffDelayMs(attempt));
      }
    }
  }

  /** Backoff exponencial acotado con jitter completo: aleatorio en [0, min(max, base·2^(n-1))]. */
  private backoffDelayMs(attempt: number): number {
    const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    return Math.floor(this.random() * ceiling);
  }
}

/** Construye el cuerpo JSON de la Messages API. */
function serializeRequest(request: LlmRequest): string {
  return JSON.stringify({
    anthropic_version: ANTHROPIC_VERSION,
    max_tokens: request.maxTokens,
    system: request.systemPrompt,
    messages: [{ role: "user", content: [{ type: "text", text: request.userPrompt }] }],
    temperature: request.temperature ?? DEFAULT_TEMPERATURE,
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Decodifica y valida estrictamente el cuerpo de respuesta; no incluye su contenido en errores. */
function toLlmResponse(rawBody: Uint8Array | undefined): LlmResponse {
  const parsed = parseJson(rawBody);
  if (!isRecord(parsed) || !Array.isArray(parsed.content)) {
    throw new ModelResponseError("Model response has an unexpected shape");
  }
  const stopReason = typeof parsed.stop_reason === "string" ? parsed.stop_reason : "unknown";
  if (BLOCKED_STOP_REASONS.has(stopReason)) {
    throw new ModelResponseError(`Model response was blocked (stop_reason=${stopReason})`);
  }
  const text = parsed.content
    .map((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .join("");
  if (text.trim().length === 0) {
    throw new ModelResponseError(`Model returned an empty response (stop_reason=${stopReason})`);
  }
  const usage = isRecord(parsed.usage) ? parsed.usage : {};
  return {
    text,
    usage: {
      inputTokens: isTokenCount(usage.input_tokens) ? usage.input_tokens : 0,
      outputTokens: isTokenCount(usage.output_tokens) ? usage.output_tokens : 0,
    },
    stopReason,
  };
}

function parseJson(rawBody: Uint8Array | undefined): unknown {
  if (!(rawBody instanceof Uint8Array)) {
    throw new ModelResponseError("Model response has no body");
  }
  try {
    return JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    // Sin `cause`: el mensaje del parser puede citar fragmentos de la salida del modelo.
    throw new ModelResponseError("Model response is not valid JSON");
  }
}
