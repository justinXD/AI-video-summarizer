/**
 * Funciones puras que derivan nombres de recursos a partir del video de origen.
 * Reutilizadas por ValidateAndEnqueue (jobName y summaryKey del mensaje) y por los pasos
 * posteriores que necesiten recalcularlos.
 */
import { createHash } from "node:crypto";

/** Prefijo de todos los resúmenes en el bucket de destino. */
export const SUMMARY_PREFIX = "summaries/";

const JOB_NAME_PREFIX = "sum-";
const JOB_NAME_HEX_LENGTH = 32;
const MP4_EXTENSION_PATTERN = /\.mp4$/i;

/**
 * Nombre determinista del trabajo de Transcribe para un video.
 *
 * @param bucket Bucket de origen (no vacío).
 * @param key Clave del objeto (no vacía).
 * @param etag ETag del objeto (no vacío).
 * @returns `sum-` seguido de los primeros 32 hex de `sha256("bucket/key/etag")`;
 *   cumple `^sum-[0-9a-f]{32}$`.
 * @throws RangeError si algún parámetro está vacío.
 */
export function buildJobName(bucket: string, key: string, etag: string): string {
  assertNonEmpty("bucket", bucket);
  assertNonEmpty("key", key);
  assertNonEmpty("etag", etag);
  const digest = createHash("sha256").update(`${bucket}/${key}/${etag}`).digest("hex");
  return `${JOB_NAME_PREFIX}${digest.slice(0, JOB_NAME_HEX_LENGTH)}`;
}

/**
 * Clave del resumen para un video.
 *
 * @param key Clave del video; debe terminar en `.mp4` (sin distinguir mayúsculas).
 * @returns `summaries/` + clave sin la extensión + `.md`. Inyectiva sobre claves distintas.
 * @throws RangeError si la clave no termina en `.mp4`.
 */
export function buildSummaryKey(key: string): string {
  if (!MP4_EXTENSION_PATTERN.test(key) || key.length === 4) {
    throw new RangeError("key must end with .mp4 and have a non-empty name");
  }
  return `${SUMMARY_PREFIX}${key.replace(MP4_EXTENSION_PATTERN, "")}.md`;
}

function assertNonEmpty(name: string, value: string): void {
  if (value.length === 0) {
    throw new RangeError(`${name} must not be empty`);
  }
}
