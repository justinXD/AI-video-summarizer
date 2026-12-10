import { describe, expect, it } from "vitest";
import { EmptyTranscriptError, InvalidTranscriptError } from "../../shared/errors.ts";
import {
  MAX_WORDS_PER_SEGMENT,
  parseTranscript,
  type TranscribeItem,
  type TranscribeOutputJson,
} from "./transcript-parser.ts";

const word = (content: string, start?: number): TranscribeItem => ({
  type: "pronunciation",
  ...(start === undefined ? {} : { start_time: String(start) }),
  alternatives: [{ content }],
});
const punct = (content: string): TranscribeItem => ({
  type: "punctuation",
  alternatives: [{ content }],
});
const output = (items: TranscribeItem[]): TranscribeOutputJson => ({ results: { items } });

describe("parseTranscript", () => {
  it("agrupa por puntuación final y adjunta la puntuación a la palabra", () => {
    const result = parseTranscript(
      output([
        word("Hola", 0.5),
        word("mundo", 1),
        punct("."),
        word("¿Qué", 3),
        word("tal", 3.5),
        punct("?"),
      ]),
    );
    expect(result).toEqual([
      { startSeconds: 0.5, text: "Hola mundo." },
      { startSeconds: 3, text: "¿Qué tal?" },
    ]);
  });

  it("no corta en comas y emite el resto sin puntuación final", () => {
    const result = parseTranscript(output([word("uno", 1), punct(","), word("dos", 2)]));
    expect(result).toEqual([{ startSeconds: 1, text: "uno, dos" }]);
  });

  it("limita los segmentos al máximo de palabras", () => {
    const items = Array.from({ length: MAX_WORDS_PER_SEGMENT + 5 }, (_, i) => word(`p${i}`, i));
    const result = parseTranscript(output(items));
    expect(result).toHaveLength(2);
    expect(result[0].text.split(" ")).toHaveLength(MAX_WORDS_PER_SEGMENT);
    expect(result[1].startSeconds).toBe(MAX_WORDS_PER_SEGMENT);
  });

  it("hereda el último inicio conocido si falta start_time y no decrece", () => {
    const result = parseTranscript(
      output([word("a", 5), punct("."), word("b"), punct("."), word("c", 2), punct(".")]),
    );
    expect(result.map((s) => s.startSeconds)).toEqual([5, 5, 5]);
  });

  it("ignora puntuación inicial y contenido vacío", () => {
    const result = parseTranscript(output([punct("."), word("", 0), word("hola", 1)]));
    expect(result).toEqual([{ startSeconds: 1, text: "hola" }]);
  });

  it("no incluye etiquetas de hablante", () => {
    const withSpeaker = {
      results: {
        items: [word("hola", 1)],
        speaker_labels: { segments: [{ speaker_label: "spk_0" }] },
      },
    };
    expect(JSON.stringify(parseTranscript(withSpeaker))).not.toContain("spk_");
  });

  it.each([
    ["items vacíos", output([])],
    ["solo puntuación", output([punct("."), punct("?")])],
  ])("lanza EmptyTranscriptError con %s", (_name, input) => {
    expect(() => parseTranscript(input)).toThrow(EmptyTranscriptError);
  });

  it.each([
    ["sin results", {}],
    ["items no es arreglo", { results: { items: "x" } }],
  ])("lanza InvalidTranscriptError %s", (_name, input) => {
    expect(() => parseTranscript(input as TranscribeOutputJson)).toThrow(InvalidTranscriptError);
  });
});
