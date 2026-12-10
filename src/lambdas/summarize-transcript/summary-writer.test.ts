import { type PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { formatSummaryDocument, type SummaryMetadata } from "./summary-formatter.ts";
import { S3SummaryWriter } from "./summary-writer.ts";

const metadata: SummaryMetadata = {
  sourceKey: 'seminarios/charla "1".mp4',
  jobName: "sum-0123456789abcdef0123456789abcdef",
  batchId: "b-20250101T000000Z-abcd",
  generatedAt: "2025-01-01T00:00:00.000Z",
};

function fakeS3(behavior: () => unknown): { s3: Pick<S3Client, "send">; inputs: unknown[] } {
  const inputs: unknown[] = [];
  const s3 = {
    send: async (command: PutObjectCommand) => {
      inputs.push(command.input);
      return behavior();
    },
  } as unknown as Pick<S3Client, "send">;
  return { s3, inputs };
}

describe("formatSummaryDocument", () => {
  it("antepone front matter sin datos sensibles y conserva el cuerpo", () => {
    const doc = formatSummaryDocument("# Título\n\n## Resumen ejecutivo\nTexto", metadata);
    expect(doc.startsWith("---\nsource: ")).toBe(true);
    expect(doc).toContain('source: "seminarios/charla \\"1\\".mp4"');
    expect(doc).toContain("\n---\n\n# Título\n");
    expect(doc).not.toMatch(/bucket|etag/i);
    expect(doc.endsWith("Texto\n")).toBe(true);
  });

  it("rechaza markdown sin encabezado de nivel 1", () => {
    expect(() => formatSummaryDocument("texto suelto", metadata)).toThrow(RangeError);
  });
});

describe("S3SummaryWriter.writeIfAbsent", () => {
  const doc = formatSummaryDocument("# T", metadata);

  it("escribe con IfNoneMatch '*' y devuelve true", async () => {
    const { s3, inputs } = fakeS3(() => ({}));
    const written = await new S3SummaryWriter(s3, "dest").writeIfAbsent(
      "summaries/a.md",
      doc,
      metadata,
    );
    expect(written).toBe(true);
    expect(inputs[0]).toMatchObject({ Bucket: "dest", Key: "summaries/a.md", IfNoneMatch: "*" });
  });

  it("trata 412 como éxito sin sobrescribir y devuelve false", async () => {
    const { s3 } = fakeS3(() => {
      throw Object.assign(new Error("precondition"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      });
    });
    await expect(
      new S3SummaryWriter(s3, "dest").writeIfAbsent("summaries/a.md", doc, metadata),
    ).resolves.toBe(false);
  });

  it("propaga otros errores y rechaza documentos vacíos", async () => {
    const { s3 } = fakeS3(() => {
      throw Object.assign(new Error("denied"), { $metadata: { httpStatusCode: 403 } });
    });
    const writer = new S3SummaryWriter(s3, "dest");
    await expect(writer.writeIfAbsent("summaries/a.md", doc, metadata)).rejects.toThrow("denied");
    await expect(writer.writeIfAbsent("summaries/a.md", "  ", metadata)).rejects.toThrow(
      RangeError,
    );
  });
});
