/**
 * Adaptadores AWS de los puertos de `ValidateAndEnqueue`: S3 (lectura de origen y consulta de
 * destino) y SQS (cola de trabajo). Ninguno escribe en el bucket de origen.
 */
import { GetObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { VideoWorkMessage } from "../../shared/video-work-message.ts";
import type { ObjectInspector, SummaryRepository, WorkQueue } from "./service.ts";

const HTTP_NOT_FOUND = 404;

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return candidate.name === "NotFound" || candidate.$metadata?.httpStatusCode === HTTP_NOT_FOUND;
}

/** Lee los primeros bytes del objeto con `GetObject` y `Range`. */
export class S3ObjectInspector implements ObjectInspector {
  private readonly client: Pick<S3Client, "send">;
  constructor(client: Pick<S3Client, "send">) {
    this.client = client;
  }

  /**
   * @param bytes Entero positivo.
   * @throws RangeError si `bytes` no es un entero positivo.
   */
  async readHeader(bucket: string, key: string, bytes: number): Promise<Uint8Array> {
    if (!Number.isInteger(bytes) || bytes < 1) {
      throw new RangeError("bytes must be a positive integer");
    }
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${bytes - 1}` }),
    );
    if (!response.Body) return new Uint8Array(0);
    return response.Body.transformToByteArray();
  }
}

/** Consulta con `HeadObject` si existe el resumen en el bucket de destino. */
export class S3SummaryRepository implements SummaryRepository {
  private readonly client: Pick<S3Client, "send">;
  private readonly summariesBucket: string;
  constructor(client: Pick<S3Client, "send">, summariesBucket: string) {
    this.client = client;
    this.summariesBucket = summariesBucket;
  }

  /** Solo un 404 significa "no existe"; cualquier otro error (p. ej. 403) se propaga. */
  async exists(summaryKey: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.summariesBucket, Key: summaryKey }),
      );
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }
}

/** Publica el mensaje de trabajo en la cola SQS. */
export class SqsWorkQueue implements WorkQueue {
  private readonly client: Pick<SQSClient, "send">;
  private readonly queueUrl: string;
  constructor(client: Pick<SQSClient, "send">, queueUrl: string) {
    this.client = client;
    this.queueUrl = queueUrl;
  }

  /**
   * Envía el mensaje de trabajo a la cola SQS.
   * @param message Mensaje validado.
   * @throws Error del SDK de SQS si el envío falla (el llamador lo trata como transitorio).
   */
  async send(message: VideoWorkMessage): Promise<void> {
    await this.client.send(
      new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(message) }),
    );
  }
}
