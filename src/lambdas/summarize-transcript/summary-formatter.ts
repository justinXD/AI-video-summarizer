/**
 * Formateador del documento Markdown final. Agrega el front matter con los metadatos de
 * origen al Markdown que devuelve `summarizer.ts` (que empieza en `# ` y no tiene front matter).
 *
 * Los metadatos solo incluyen datos no sensibles: nombre del archivo de origen (clave del
 * objeto), identificadores de trabajo y lote, y la fecha de generación. No incluyen el
 * nombre del bucket, el ETag, ni ARN, cuentas o rutas internas.
 */

/** Metadatos de origen que se escriben en el front matter. */
export interface SummaryMetadata {
  /** Clave del video de origen (`<carpeta>/<nombre>.mp4`). */
  readonly sourceKey: string;
  /** `sum-<32 hex>`: nombre del trabajo derivado de bucket, clave y ETag. */
  readonly jobName: string;
  readonly batchId: string;
  /** Marca de tiempo ISO-8601 de la generación. */
  readonly generatedAt: string;
}

const FRONT_MATTER_DELIMITER = "---";
const SUMMARY_LANGUAGE = "es";

/**
 * Serializa un valor como escalar YAML entre comillas dobles. JSON es un subconjunto válido
 * de YAML para cadenas, por lo que escapa comillas, barras y saltos de línea sin permitir
 * que un valor inyecte claves nuevas en el front matter.
 */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** Construye el bloque de front matter, incluidos los delimitadores `---`. */
export function buildFrontMatter(metadata: SummaryMetadata): string {
  return [
    FRONT_MATTER_DELIMITER,
    `source: ${yamlString(metadata.sourceKey)}`,
    `jobName: ${yamlString(metadata.jobName)}`,
    `batchId: ${yamlString(metadata.batchId)}`,
    `generatedAt: ${yamlString(metadata.generatedAt)}`,
    `language: ${yamlString(SUMMARY_LANGUAGE)}`,
    FRONT_MATTER_DELIMITER,
  ].join("\n");
}

/**
 * Compone el documento final: front matter, línea en blanco y el Markdown del resumen.
 * El resultado comienza con `---` y termina con un único salto de línea.
 *
 * @param markdown Markdown del resumen. Debe empezar con un encabezado de nivel 1 (`# `).
 * @param metadata Metadatos de origen para el front matter.
 * @returns Documento completo listo para escribir.
 * @throws RangeError si `markdown` está vacío o no empieza con `# `.
 */
export function formatSummaryDocument(markdown: string, metadata: SummaryMetadata): string {
  const body = markdown.trim();
  if (!body.startsWith("# ")) {
    throw new RangeError("Summary markdown must start with a level-1 heading");
  }
  return `${buildFrontMatter(metadata)}\n\n${body}\n`;
}
