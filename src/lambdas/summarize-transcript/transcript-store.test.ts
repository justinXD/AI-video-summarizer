import { type GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { InvalidTranscriptError } from "../../shared/errors.ts";
import { S3TranscriptStore } from "./transcript-store.ts";

function fakeS3(body: string | undefined) {
  const inputs: unknown[] = [];
  const s3 = {
    send: async (command: GetObjectCommand) => {
      inputs.push(command.input);
      return body === undefined ? {} : { Body: { transformToString: async () => body } };
    },
  } as unknown as Pick<S3Client, "send">;
  return { s3, inputs };
}

describe("S3TranscriptStore.read", () => {
  it("lee del bucket intermedio y deserializa el JSON", async () => {
    const { s3, inputs } = fakeS3('{"results":{"items":[]}}');

    const result = await new S3TranscriptStore(s3, "transcripts-bucket").read("transcripts/a.json");

    expect(result).toEqual({ results: { items: [] } });
    expect(inputs[0]).toEqual({ Bucket: "transcripts-bucket", Key: "transcripts/a.json" });
  });

  it("lanza InvalidTranscriptError si el objeto no tiene cuerpo", async () => {
    const { s3 } = fakeS3(undefined);
    await expect(new S3TranscriptStore(s3, "b").read("transcripts/a.json")).rejects.toThrow(
      InvalidTranscriptError,
    );
  });

  it("lanza InvalidTranscriptError sin citar el contenido si el JSON es inválido", async () => {
    const { s3 } = fakeS3("texto secreto {");
    const error = await new S3TranscriptStore(s3, "b").read("transcripts/a.json").catch((e) => e);
    expect(error).toBeInstanceOf(InvalidTranscriptError);
    expect((error as Error).message).not.toContain("secreto");
  });
});
