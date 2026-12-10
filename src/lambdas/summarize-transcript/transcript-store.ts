/** Lectura de la transcripción intermedia desde S3. */

import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { InvalidTranscriptError } from "../../shared/errors.ts";
import type { TranscribeOutputJson } from "./transcript-parser.ts";

/** Puerto de lectura de la transcripción intermedia. */
export interface TranscriptStore {
  /**
   * Lee y deserializa el JSON de salida de Transcribe.
   *
   * @param key Clave del objeto (`transcripts/<jobName>.json`).
   * @throws InvalidTranscriptError si el objeto no tiene cuerpo o no es JSON válido.
   */
  read(key: string): Promise<TranscribeOutputJson>;
}

/** Adaptador S3 de {@link TranscriptStore} sobre el bucket intermedio. */
export class S3TranscriptStore implements TranscriptStore {
  private readonly s3: Pick<S3Client, "send">;
  private readonly bucket: string;
  constructor(s3: Pick<S3Client, "send">, bucket: string) {
    this.s3 = s3;
    this.bucket = bucket;
  }

  /**
   * Descarga y parsea el JSON de Transcribe.
   * @param key Clave S3.
   * @returns Salida de Transcribe.
   * @throws {InvalidTranscriptError} si el objeto falta o no es JSON válido.
   */
  async read(key: string): Promise<TranscribeOutputJson> {
    const response = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!response.Body) {
      throw new InvalidTranscriptError("Transcript object has no body");
    }
    const raw = await response.Body.transformToString("utf-8");
    try {
      return JSON.parse(raw) as TranscribeOutputJson;
    } catch (error) {
      // No se incluye el contenido ni el mensaje del parser (podría citar texto).
      throw new InvalidTranscriptError("Transcript object is not valid JSON", { cause: error });
    }
  }
}
