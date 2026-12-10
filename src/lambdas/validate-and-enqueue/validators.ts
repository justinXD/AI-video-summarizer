/**
 * Validaciones puras de un objeto subido al bucket de origen (Requirements 1.2 a 1.7).
 * No realizan I/O: el llamador aporta la clave, el tamaño y los primeros bytes leídos.
 */
import type { RejectReason } from "../../shared/statuses.ts";
import { MAX_VIDEO_SIZE_BYTES } from "../../shared/video-work-message.ts";

/** Longitud máxima de la clave, incluida la extensión. */
const MAX_KEY_LENGTH = 900;

/** Lista blanca de caracteres de la clave (la extensión se valida por separado). */
const KEY_ALLOW_LIST = new RegExp(`^[A-Za-z0-9._\\-/ ()]{1,${MAX_KEY_LENGTH}}$`);

const MP4_EXTENSION = ".mp4";

/** Posición de la firma `ftyp` dentro de la cabecera MP4: bytes 4 a 8 (fin exclusivo). */
const FTYP_START = 4;
const FTYP_END = 8;
const FTYP_BYTES = [0x66, 0x74, 0x79, 0x70] as const; // "ftyp"

/** Resultado de una validación: `null` si es válido, o la razón de rechazo. */
export type ValidationResult = RejectReason | null;

/**
 * Comprueba que la clave termina en `.mp4`, sin distinguir mayúsculas.
 *
 * @returns `invalid-extension` si no cumple; `null` en caso contrario.
 */
export function validateExtension(key: string): ValidationResult {
  return key.toLowerCase().endsWith(MP4_EXTENSION) ? null : "invalid-extension";
}

/**
 * Comprueba la clave contra la lista blanca de caracteres y rechaza la secuencia `..`.
 *
 * @returns `invalid-key` si no cumple; `null` en caso contrario.
 */
export function validateKey(key: string): ValidationResult {
  return KEY_ALLOW_LIST.test(key) && !key.includes("..") ? null : "invalid-key";
}

/**
 * Comprueba que el tamaño está entre 1 byte y 2 GiB (inclusive).
 *
 * @param sizeBytes Tamaño del objeto en bytes, tomado del evento S3.
 * @returns `empty-object` si es 0, `too-large` si supera 2 GiB; `null` en caso contrario.
 *   Un valor negativo, no entero o no finito se trata como `empty-object` (no es un tamaño utilizable).
 */
export function validateSize(sizeBytes: number): ValidationResult {
  if (sizeBytes > MAX_VIDEO_SIZE_BYTES) return "too-large";
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) return "empty-object";
  return null;
}

/**
 * Indica si la cabecera contiene la firma `ftyp` en los bytes 4 a 8.
 *
 * @param header Primeros bytes del objeto (se esperan al menos 8).
 */
export function hasFtypSignature(header: Uint8Array): boolean {
  if (header.length < FTYP_END) return false;
  return FTYP_BYTES.every((byte, index) => header[FTYP_START + index] === byte);
}

/**
 * Comprueba la firma MP4 de la cabecera.
 *
 * @returns `invalid-signature` si falta la firma `ftyp`; `null` en caso contrario.
 */
export function validateSignature(header: Uint8Array): ValidationResult {
  return hasFtypSignature(header) ? null : "invalid-signature";
}

/**
 * Valida clave, extensión y tamaño en el orden definido por el diseño
 * (clave, extensión, vacío, demasiado grande). La firma se comprueba aparte
 * con {@link validateSignature} porque requiere leer el objeto.
 *
 * @returns La primera razón de rechazo, o `null` si las tres comprobaciones pasan.
 */
export function validateKeyAndSize(key: string, sizeBytes: number): ValidationResult {
  return validateKey(key) ?? validateExtension(key) ?? validateSize(sizeBytes);
}
