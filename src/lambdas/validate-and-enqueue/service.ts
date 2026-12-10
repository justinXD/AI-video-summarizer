/**
 * Servicio de `ValidateAndEnqueue`: decide qué hacer con un objeto subido al bucket de origen
 * (Requirements 1.1 a 1.7, 1.9, 2.1 a 2.3, 2.6).
 *
 * Solo decide. No registra estado de lote, no envía mensajes y no escribe en ningún bucket;
 * eso es responsabilidad del handler (tarea 4.2), que usa los puertos de {@link ValidateAndEnqueuePorts}.
 */
import { buildJobName, buildSummaryKey } from "../../shared/naming.ts";
import type { BatchCloseScheduler } from "../../shared/batch-close-scheduler.ts";
import type { BatchStateRepository } from "../../shared/batch-state-repository.ts";
import type { RejectReason } from "../../shared/statuses.ts";
import {
  VIDEO_WORK_MESSAGE_SCHEMA_VERSION,
  type VideoWorkMessage,
} from "../../shared/video-work-message.ts";
import { validateKeyAndSize, validateSignature } from "./validators.ts";

/** Motivos de rechazo de un video, reexportados para los consumidores del servicio. */
export type { RejectReason };

/** Número de bytes iniciales que se leen para comprobar la firma `ftyp` (bytes 4 a 8). */
export const SIGNATURE_HEADER_BYTES = 32;

/** Mensaje de trabajo sin `batchId`; el handler lo agrega al conocer el lote abierto. */
export type PendingVideoWorkMessage = Omit<VideoWorkMessage, "batchId">;

/** Resultado de validar un objeto S3: aceptado con su mensaje de trabajo, omitido o rechazado con motivo. */
export type ValidationOutcome =
  | { readonly kind: "enqueue"; readonly message: PendingVideoWorkMessage }
  | { readonly kind: "skip-already-summarized"; readonly summaryKey: string }
  | { readonly kind: "reject"; readonly reason: RejectReason };

/** Puerto de lectura del bucket de origen (adaptador S3). Solo lectura. */
export interface ObjectInspector {
  /** Devuelve hasta `bytes` bytes iniciales del objeto. */
  readHeader(bucket: string, key: string, bytes: number): Promise<Uint8Array>;
}

/** Puerto de consulta del bucket de destino (adaptador S3). */
export interface SummaryRepository {
  exists(summaryKey: string): Promise<boolean>;
}

/** Puerto de la cola de trabajo (adaptador SQS). */
export interface WorkQueue {
  send(message: VideoWorkMessage): Promise<void>;
}

/** Puertos que usa `validateObject`. */
export interface ValidationPorts {
  readonly inspector: ObjectInspector;
  readonly summaries: SummaryRepository;
}

/** Todos los puertos de la Lambda; el handler los recibe agrupados. */
export interface ValidateAndEnqueuePorts extends ValidationPorts {
  readonly queue: WorkQueue;
  readonly batchState: BatchStateRepository;
  readonly scheduler: BatchCloseScheduler;
}

/** Datos de un objeto tomados del evento S3, con la clave ya decodificada. */
export interface SourceObject {
  readonly bucket: string;
  readonly key: string;
  readonly etag: string;
  readonly sizeBytes: number;
  /** Marca ISO-8601 del evento. */
  readonly submittedAt: string;
}

/**
 * Valida un objeto y decide si se encola, se omite o se rechaza.
 *
 * Orden: clave, extensión, tamaño, firma `ftyp` y, solo si el formato es válido, existencia del
 * resumen. Un resumen existente produce `skip-already-summarized` sin comparar etag, tamaño ni fecha.
 *
 * @param object Objeto del evento S3.
 * @param ports Puertos de lectura de origen y consulta de destino.
 * @returns La decisión.
 * @throws Error de infraestructura (lectura de cabecera o consulta del resumen) para que el
 *   llamador trate el registro como fallo transitorio.
 */
export async function validateObject(
  object: SourceObject,
  ports: ValidationPorts,
): Promise<ValidationOutcome> {
  const formatRejection = validateKeyAndSize(object.key, object.sizeBytes);
  if (formatRejection) return { kind: "reject", reason: formatRejection };

  const header = await ports.inspector.readHeader(
    object.bucket,
    object.key,
    SIGNATURE_HEADER_BYTES,
  );
  const signatureRejection = validateSignature(header);
  if (signatureRejection) return { kind: "reject", reason: signatureRejection };

  const summaryKey = buildSummaryKey(object.key);
  if (await ports.summaries.exists(summaryKey)) {
    return { kind: "skip-already-summarized", summaryKey };
  }

  return {
    kind: "enqueue",
    message: {
      schemaVersion: VIDEO_WORK_MESSAGE_SCHEMA_VERSION,
      bucket: object.bucket,
      key: object.key,
      etag: object.etag,
      sizeBytes: object.sizeBytes,
      jobName: buildJobName(object.bucket, object.key, object.etag),
      summaryKey,
      submittedAt: object.submittedAt,
    },
  };
}
