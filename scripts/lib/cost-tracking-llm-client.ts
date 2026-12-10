/**
 * Decorador de `LlmClient` que acumula tokens y costo por llamada.
 *
 * `summarizeSegments` solo devuelve tokens agregados, sin distinguir el modelo de cada fase,
 * por lo que el costo (que depende del modelo) se mide aquí, en el borde del puerto.
 */
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
} from "../../src/lambdas/summarize-transcript/llm-client.ts";
import {
  addCostedUsage,
  calculateCost,
  ZERO_COSTED_USAGE,
  type CostedUsage,
  type ModelPricing,
} from "./cost.ts";

export class CostTrackingLlmClient implements LlmClient {
  private total: CostedUsage = ZERO_COSTED_USAGE;

  private readonly inner: LlmClient;
  private readonly pricingByModelId: ReadonlyMap<string, ModelPricing>;
  /**
   * @param inner Cliente real (p. ej. `AnthropicMessagesClient`).
   * @param pricingByModelId Precio por `modelId`; un modelo ausente es un error de configuración.
   */
  constructor(inner: LlmClient, pricingByModelId: ReadonlyMap<string, ModelPricing>) {
    this.inner = inner;
    this.pricingByModelId = pricingByModelId;
  }

  /** @throws Error si no hay precio configurado para `request.modelId`. */
  async complete(request: LlmRequest): Promise<LlmResponse> {
    const pricing = this.pricingByModelId.get(request.modelId);
    if (!pricing) {
      throw new Error("No hay precio configurado para el modelo solicitado.");
    }
    const response = await this.inner.complete(request);
    this.total = addCostedUsage(this.total, {
      ...response.usage,
      costUsd: calculateCost(response.usage, pricing),
    });
    return response;
  }

  /** Consumo y costo acumulados desde la creación del decorador. */
  get usage(): CostedUsage {
    return this.total;
  }
}
