import { InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { describe, expect, it, vi } from "vitest";
import { ModelResponseError, ThrottledError } from "../../shared/errors.ts";
import { AnthropicMessagesClient } from "./anthropic-messages-client.ts";
import type { LlmRequest } from "./llm-client.ts";

const request: LlmRequest = {
  modelId: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  systemPrompt: "sistema",
  userPrompt: "usuario",
  maxTokens: 100,
};

const SECRET_TEXT = "SECRETO-DEL-MODELO";

const encode = (payload: unknown): { body: Uint8Array } => ({
  body: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
});

const okPayload = {
  content: [{ type: "text", text: "Hola" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 5 },
};

const throttle = (): Error =>
  Object.assign(new Error("slow down"), { name: "ThrottlingException" });

function build(send: ReturnType<typeof vi.fn>, maxAttempts = 3) {
  const sleep = vi.fn().mockResolvedValue(undefined);
  const client = new AnthropicMessagesClient({ send } as never, {
    maxAttempts,
    sleep,
    random: () => 0.5,
    baseDelayMs: 100,
    maxDelayMs: 150,
  });
  return { client, sleep };
}

describe("AnthropicMessagesClient", () => {
  it("envía el cuerpo Messages API con el perfil us. y devuelve texto y uso", async () => {
    const send = vi.fn().mockResolvedValue(encode(okPayload));
    const { client } = build(send);

    const response = await client.complete(request);

    expect(response).toEqual({
      text: "Hola",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "end_turn",
    });
    const command = send.mock.calls[0]![0] as InvokeModelCommand;
    expect(command).toBeInstanceOf(InvokeModelCommand);
    expect(command.input.modelId).toBe(request.modelId);
    expect(command.input.contentType).toBe("application/json");
    expect(JSON.parse(command.input.body as string)).toEqual({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 100,
      system: "sistema",
      messages: [{ role: "user", content: [{ type: "text", text: "usuario" }] }],
      temperature: 0.2,
    });
  });

  it("usa la temperatura de la solicitud cuando se indica", async () => {
    const send = vi.fn().mockResolvedValue(encode(okPayload));
    await build(send).client.complete({ ...request, temperature: 0.7 });

    const command = send.mock.calls[0]![0] as InvokeModelCommand;
    expect(JSON.parse(command.input.body as string).temperature).toBe(0.7);
  });

  it("concatena los bloques de texto e ignora los de otro tipo", async () => {
    const send = vi.fn().mockResolvedValue(
      encode({
        ...okPayload,
        stop_reason: "max_tokens",
        content: [
          { type: "text", text: "Uno " },
          { type: "thinking", thinking: "x" },
          { type: "text", text: "dos" },
        ],
      }),
    );

    await expect(build(send).client.complete(request)).resolves.toMatchObject({
      text: "Uno dos",
      stopReason: "max_tokens",
    });
  });

  it("reintenta con backoff acotado ante limitación de tasa y luego tiene éxito", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(throttle())
      .mockRejectedValueOnce(Object.assign(new Error("x"), { $metadata: { httpStatusCode: 429 } }))
      .mockResolvedValue(encode(okPayload));
    const { client, sleep } = build(send);

    await expect(client.complete(request)).resolves.toMatchObject({ text: "Hola" });

    expect(send).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([50, 75]);
  });

  it("lanza ThrottledError al agotar los intentos", async () => {
    const send = vi.fn().mockRejectedValue(throttle());
    const { client, sleep } = build(send);

    await expect(client.complete(request)).rejects.toBeInstanceOf(ThrottledError);
    expect(send).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("no reintenta errores que no son de limitación de tasa", async () => {
    const failure = Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    const send = vi.fn().mockRejectedValue(failure);
    const { client } = build(send);

    await expect(client.complete(request)).rejects.toBe(failure);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("traduce respuestas vacías, rechazadas y de forma inesperada a ModelResponseError", async () => {
    const cases = [
      encode({ ...okPayload, content: [] }),
      encode({ ...okPayload, content: [{ type: "text", text: "  " }] }),
      encode({ ...okPayload, stop_reason: "refusal" }),
      encode({ content: "no es una lista" }),
      encode("[1, 2]"),
      { body: undefined },
    ];
    for (const result of cases) {
      const send = vi.fn().mockResolvedValue(result);
      await expect(build(send).client.complete(request)).rejects.toBeInstanceOf(ModelResponseError);
    }
  });

  it("tolera uso ausente o con tipos inválidos poniendo 0", async () => {
    const send = vi
      .fn()
      .mockResolvedValue(encode({ ...okPayload, usage: { input_tokens: "7", output_tokens: -1 } }));

    await expect(build(send).client.complete(request)).resolves.toMatchObject({
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it("no filtra prompts ni salida del modelo en los mensajes de error", async () => {
    const invalidJson = vi.fn().mockResolvedValue(encode(`{"content": "${SECRET_TEXT}`));
    const refusal = vi.fn().mockResolvedValue(
      encode({
        ...okPayload,
        stop_reason: "refusal",
        content: [{ type: "text", text: SECRET_TEXT }],
      }),
    );
    const secretRequest = { ...request, userPrompt: SECRET_TEXT, systemPrompt: SECRET_TEXT };

    for (const send of [invalidJson, refusal]) {
      const error = await build(send)
        .client.complete(secretRequest)
        .catch((caught: unknown) => caught as Error);
      expect(error).toBeInstanceOf(ModelResponseError);
      expect((error as Error).message).not.toContain(SECRET_TEXT);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it("rechaza maxAttempts inválido", () => {
    expect(
      () => new AnthropicMessagesClient({ send: vi.fn() } as never, { maxAttempts: 0 }),
    ).toThrow(RangeError);
  });
});
