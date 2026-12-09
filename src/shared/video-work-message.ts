/**
 * Contrato del mensaje de la cola de trabajo (una unidad por video).
 * Las reglas de validación están definidas en el documento de diseño, sección "Data Models".
 */

/** Versión actual del esquema del mensaje. */
export const VIDEO_WORK_MESSAGE_SCHEMA_VERSION = 1;

/** Tamaño máximo admitido por Transcribe: 2 GiB. */
export const MAX_VIDEO_SIZE_BYTES = 2_147_483_648;

/** Mensaje de trabajo de un video, transportado por SQS y Step Functions. Sin nombres de archivo. */
export interface VideoWorkMessage {
  readonly schemaVersion: typeof VIDEO_WORK_MESSAGE_SCHEMA_VERSION;
  /** Lote abierto al que pertenece el video. */
  readonly batchId: string;
  readonly bucket: string;
  readonly key: string;
  readonly etag: string;
  readonly sizeBytes: number;
  /** `sum-<32 hex>`, derivado de bucket, clave y etag. */
  readonly jobName: string;
  /** Clave destino: `summaries/<key sin .mp4>.md`. */
  readonly summaryKey: string;
  /** Marca de tiempo ISO-8601. */
  readonly submittedAt: string;
}

const BATCH_ID_PATTERN = /^b-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$/;
const JOB_NAME_PATTERN = /^sum-[0-9a-f]{32}$/;
const KEY_PATTERN = /^[A-Za-z0-9._\-/ ()]{1,900}\.mp4$/i;

/**
 * Comprueba la forma y las reglas de un mensaje recibido de la cola.
 *
 * @param value Valor ya deserializado (por ejemplo, el cuerpo JSON del mensaje).
 * @returns Lista de problemas; vacía si el mensaje es válido.
 */
export function validateVideoWorkMessage(value: unknown): string[] {
  if (typeof value !== "object" || value === null) {
    return ["message must be an object"];
  }
  const message = value as Record<string, unknown>;
  const issues: string[] = [];

  if (message.schemaVersion !== VIDEO_WORK_MESSAGE_SCHEMA_VERSION) {
    issues.push(`schemaVersion must be ${VIDEO_WORK_MESSAGE_SCHEMA_VERSION}`);
  }
  if (typeof message.batchId !== "string" || !BATCH_ID_PATTERN.test(message.batchId)) {
    issues.push("batchId has an invalid format");
  }
  for (const field of ["bucket", "etag"] as const) {
    if (typeof message[field] !== "string" || message[field].length === 0) {
      issues.push(`${field} must be a non-empty string`);
    }
  }
  if (
    typeof message.key !== "string" ||
    !KEY_PATTERN.test(message.key) ||
    message.key.includes("..")
  ) {
    issues.push("key has an invalid format");
  }
  if (
    typeof message.sizeBytes !== "number" ||
    !Number.isInteger(message.sizeBytes) ||
    message.sizeBytes < 1 ||
    message.sizeBytes > MAX_VIDEO_SIZE_BYTES
  ) {
    issues.push(`sizeBytes must be an integer between 1 and ${MAX_VIDEO_SIZE_BYTES}`);
  }
  if (typeof message.jobName !== "string" || !JOB_NAME_PATTERN.test(message.jobName)) {
    issues.push("jobName has an invalid format");
  }
  if (typeof message.key === "string" && message.summaryKey !== expectedSummaryKey(message.key)) {
    issues.push("summaryKey must be summaries/<key without .mp4>.md");
  }
  if (typeof message.submittedAt !== "string" || Number.isNaN(Date.parse(message.submittedAt))) {
    issues.push("submittedAt must be an ISO-8601 timestamp");
  }
  return issues;
}

function expectedSummaryKey(key: string): string {
  return `summaries/${key.replace(/\.mp4$/i, "")}.md`;
}
