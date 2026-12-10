/**
 * Escritura idempotente del resumen en el bucket destino.
 *
 * Usa `PutObject` con `IfNoneMatch: '*'`: S3 rechaza con 412 si la clave ya existe, de modo
 * que nunca se sobrescribe un resumen previo, ni siquiera ante ejecuciones concurrentes.
 * El cifrado con la CMK lo aplica la configuración por defecto del bucket.
 */
import { PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { SummaryMetadata } from "./summary-formatter.ts";

/** Metadatos del resumen, reexportados para los consumidores del escritor. */
export type { SummaryMetadata } from "./summary-formatter.ts";

/** Puerto de escritura del resumen final. */
export interface SummaryWriter {
  /**
   * Escribe el documento solo si la clave no existe.
   *
   * @param summaryKey Clave destino (`summaries/<clave sin .mp4>.md`).
   * @param markdown Documento completo (con front matter o encabezado `# `); no vacío.
   * @param metadata Metadatos de origen, para trazabilidad en la capa que invoca.
   * @returns `true` si escribió; `false` si el objeto ya existía (no se modifica).
   * @throws RangeError si `markdown` está vacío o no empieza con `#` ni con front matter.
   * @throws Error cualquier fallo de S3 distinto de 412 se propaga.
   */
  writeIfAbsent(summaryKey: string, markdown: string, metadata: SummaryMetadata): Promise<boolean>;
}

const PRECONDITION_FAILED_STATUS = 412;
const MARKDOWN_CONTENT_TYPE = "text/markdown; charset=utf-8";

function isPreconditionFailed(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.$metadata?.httpStatusCode === PRECONDITION_FAILED_STATUS ||
    candidate.name === "PreconditionFailed"
  );
}

function assertValidDocument(markdown: string): void {
  if (markdown.trim().length === 0) {
    throw new RangeError("Summary document must not be empty");
  }
  if (!markdown.startsWith("#") && !markdown.startsWith("---")) {
    throw new RangeError("Summary document must start with a heading or front matter");
  }
}

/**
 * Adaptador de `SummaryWriter` que guarda el Markdown en S3 cifrado con la clave KMS del stack.
 * @throws Error del SDK de S3 si la escritura falla.
 */
export class S3SummaryWriter implements SummaryWriter {
  private readonly s3: Pick<S3Client, "send">;
  private readonly bucket: string;
  constructor(s3: Pick<S3Client, "send">, bucket: string) {
    this.s3 = s3;
    this.bucket = bucket;
  }

  async writeIfAbsent(
    summaryKey: string,
    markdown: string,
    // La metadata ya está incorporada al documento como front matter; no se envía como
    // metadatos de objeto S3 para no exponer nombres de archivo en cabeceras.
    _metadata: SummaryMetadata,
  ): Promise<boolean> {
    assertValidDocument(markdown);
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: summaryKey,
          Body: markdown,
          ContentType: MARKDOWN_CONTENT_TYPE,
          IfNoneMatch: "*",
        }),
      );
      return true;
    } catch (error) {
      if (isPreconditionFailed(error)) {
        return false;
      }
      throw error;
    }
  }
}
