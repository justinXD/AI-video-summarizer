import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createLogger, REDACTED, toErrorName, UNKNOWN_ERROR_NAME } from "./logger.js";

function capture() {
  const lines: string[] = [];
  return { lines, logger: createLogger("test", (line) => lines.push(line)) };
}

describe("Logger", () => {
  it("escribe una línea JSON con claves, contadores, duraciones y nombre de error", () => {
    const { lines, logger } = capture();
    logger.error("VideoFailed", {
      keys: { batchId: "b-1" },
      counts: { chunks: 3 },
      durationsMs: { total: 120 },
      errorName: "ThrottlingException",
    });
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      level: "ERROR",
      component: "test",
      event: "VideoFailed",
      keys: { batchId: "b-1" },
      counts: { chunks: 3 },
      durationsMs: { total: 120 },
      errorName: "ThrottlingException",
    });
  });

  it("redacta valores de campos que nombran contenido", () => {
    const { lines, logger } = capture();
    logger.info("Evento", {
      keys: { transcript: "texto secreto", summary: "otro", batchId: "b-1" },
    });
    const parsed = JSON.parse(lines[0] ?? "");
    expect(parsed.keys).toEqual({ transcript: REDACTED, summary: REDACTED, batchId: "b-1" });
    expect(lines[0]).not.toContain("texto secreto");
  });

  it("neutraliza valores con saltos de línea o demasiado largos y números no finitos", () => {
    const { lines, logger } = capture();
    logger.info("Evento", {
      keys: { a: "linea1\nlinea2", b: "x".repeat(2000) },
      counts: { ok: 1, bad: Number.NaN, inf: Infinity },
    });
    const parsed = JSON.parse(lines[0] ?? "");
    expect(parsed.keys).toEqual({ a: REDACTED, b: REDACTED });
    expect(parsed.counts).toEqual({ ok: 1 });
    expect(lines).toHaveLength(1);
  });

  it("sustituye nombres de error que parecen mensajes", () => {
    const { lines, logger } = capture();
    logger.error("Fallo", { errorName: "No se pudo leer: texto del resumen" });
    expect(JSON.parse(lines[0] ?? "").errorName).toBe(UNKNOWN_ERROR_NAME);
  });

  it("toErrorName usa el nombre del error y nunca su mensaje", () => {
    const error = new TypeError("contenido sensible");
    expect(toErrorName(error)).toBe("TypeError");
    expect(toErrorName("cadena")).toBe(UNKNOWN_ERROR_NAME);
  });

  it("propiedad: nunca emite más de una línea ni valores con saltos de línea", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (name, value) => {
        const { lines, logger } = capture();
        logger.info("Evento", { keys: { [name]: value }, errorName: value });
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain("\n");
        expect(() => JSON.parse(lines[0] ?? "")).not.toThrow();
      }),
      { numRuns: 100 },
    );
  });
});
