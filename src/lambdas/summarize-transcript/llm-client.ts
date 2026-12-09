/**
 * Puerto `LlmClient`: contrato mínimo para invocar un modelo de lenguaje sin acoplar
 * el resumidor a Bedrock. El adaptador de producción es `anthropic-messages-client.ts`.
 */

/** Solicitud de una sola vuelta (sin streaming) a un modelo de lenguaje. */
export interface LlmRequest {
  /** ID del perfil de inferencia (p. ej. `us.anthropic.claude-haiku-4-5-...`). */
  readonly modelId: string;
  /** Instrucciones del sistema. La transcripción nunca debe ir aquí. */
  readonly systemPrompt: string;
  /** Mensaje del usuario; contiene la transcripción delimitada como datos. */
  readonly userPrompt: string;
  /** Máximo de tokens de salida. Entero positivo. */
  readonly maxTokens: number;
  /** Temperatura de muestreo entre 0 y 1. Si se omite, se usa el valor del adaptador. */
  readonly temperature?: number;
}

/** Consumo de tokens reportado por el modelo. */
export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Respuesta utilizable del modelo (texto no vacío). */
export interface LlmResponse {
  readonly text: string;
  readonly usage: LlmUsage;
  /** Motivo de finalización informado por el proveedor (p. ej. `end_turn`, `max_tokens`). */
  readonly stopReason: string;
}

/** Puerto del modelo de lenguaje; permite sustituir Bedrock en pruebas y en la evaluación. */
export interface LlmClient {
  /**
   * Genera una respuesta.
   * @throws ThrottledError si hay limitación de tasa tras agotar los reintentos.
   * @throws ModelResponseError si la respuesta está vacía o fue bloqueada.
   */
  complete(request: LlmRequest): Promise<LlmResponse>;
}
