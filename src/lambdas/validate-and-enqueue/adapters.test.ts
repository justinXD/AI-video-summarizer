import { describe, expect, it } from "vitest";
import type { VideoWorkMessage } from "../../shared/video-work-message.ts";
import { S3ObjectInspector, S3SummaryRepository, SqsWorkQueue } from "./adapters.ts";

type Sent = { constructor: { name: string }; input: Record<string, unknown> };

function fakeClient(handler: (command: Sent) => unknown) {
  const sent: Sent[] = [];
  return {
    sent,
    client: {
      send: async (command: Sent) => {
        sent.push(command);
        return handler(command);
      },
    } as never,
  };
}

describe("S3ObjectInspector", () => {
  it("lee solo el rango inicial con GetObject", async () => {
    const { client, sent } = fakeClient(() => ({
      Body: { transformToByteArray: async () => Uint8Array.from([1, 2]) },
    }));
    const header = await new S3ObjectInspector(client).readHeader("b", "k.mp4", 32);
    expect(header).toEqual(Uint8Array.from([1, 2]));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.constructor.name).toBe("GetObjectCommand");
    expect(sent[0]?.input).toMatchObject({ Bucket: "b", Key: "k.mp4", Range: "bytes=0-31" });
  });

  it("rechaza un número de bytes inválido", async () => {
    const { client } = fakeClient(() => ({}));
    await expect(new S3ObjectInspector(client).readHeader("b", "k", 0)).rejects.toThrow(RangeError);
  });
});

describe("S3SummaryRepository", () => {
  it("devuelve true si existe y false ante 404", async () => {
    const found = fakeClient(() => ({}));
    expect(await new S3SummaryRepository(found.client, "dst").exists("summaries/a.md")).toBe(true);
    const missing = fakeClient(() => {
      throw Object.assign(new Error("nf"), {
        name: "NotFound",
        $metadata: { httpStatusCode: 404 },
      });
    });
    expect(await new S3SummaryRepository(missing.client, "dst").exists("summaries/a.md")).toBe(
      false,
    );
  });

  it("propaga errores distintos de 404", async () => {
    const denied = fakeClient(() => {
      throw Object.assign(new Error("denied"), {
        name: "Forbidden",
        $metadata: { httpStatusCode: 403 },
      });
    });
    await expect(new S3SummaryRepository(denied.client, "dst").exists("x")).rejects.toThrow(
      "denied",
    );
  });
});

describe("SqsWorkQueue", () => {
  it("envía el mensaje serializado a la cola", async () => {
    const { client, sent } = fakeClient(() => ({}));
    const message = { schemaVersion: 1, key: "k.mp4" } as unknown as VideoWorkMessage;
    await new SqsWorkQueue(client, "https://sqs.example/queue").send(message);
    expect(sent[0]?.input).toEqual({
      QueueUrl: "https://sqs.example/queue",
      MessageBody: JSON.stringify(message),
    });
  });
});
