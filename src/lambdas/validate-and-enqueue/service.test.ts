import { describe, expect, it } from "vitest";
import { buildJobName, buildSummaryKey } from "../../shared/naming.ts";
import { validateVideoWorkMessage } from "../../shared/video-work-message.ts";
import {
  validateObject,
  type ObjectInspector,
  type SourceObject,
  type SummaryRepository,
} from "./service.ts";

const MP4_HEADER = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);

const baseObject: SourceObject = {
  bucket: "source-bucket",
  key: "charlas/seminario 1.mp4",
  etag: "etag-1",
  sizeBytes: 1000,
  submittedAt: "2025-01-01T00:00:00.000Z",
};

function ports(options: { header?: Uint8Array; summaryExists?: boolean } = {}) {
  const calls = { header: 0, exists: [] as string[] };
  const inspector: ObjectInspector = {
    readHeader: async () => {
      calls.header += 1;
      return options.header ?? MP4_HEADER;
    },
  };
  const summaries: SummaryRepository = {
    exists: async (summaryKey) => {
      calls.exists.push(summaryKey);
      return options.summaryExists ?? false;
    },
  };
  return { ports: { inspector, summaries }, calls };
}

describe("validateObject", () => {
  it("encola un video válido y nuevo con un mensaje que cumple el contrato", async () => {
    const { ports: p } = ports();
    const outcome = await validateObject(baseObject, p);
    expect(outcome.kind).toBe("enqueue");
    if (outcome.kind !== "enqueue") return;
    expect(outcome.message.jobName).toBe(buildJobName("source-bucket", baseObject.key, "etag-1"));
    expect(outcome.message.summaryKey).toBe(buildSummaryKey(baseObject.key));
    const full = { ...outcome.message, batchId: "b-20250101T000000Z-abcd" };
    expect(validateVideoWorkMessage(full)).toEqual([]);
  });

  it.each([
    ["invalid-extension", { key: "video.mov" }],
    ["invalid-key", { key: "a/../b.mp4" }],
    ["empty-object", { sizeBytes: 0 }],
    ["too-large", { sizeBytes: 2_147_483_649 }],
  ])("rechaza con %s sin leer origen ni consultar destino", async (reason, override) => {
    const { ports: p, calls } = ports();
    const outcome = await validateObject({ ...baseObject, ...override }, p);
    expect(outcome).toEqual({ kind: "reject", reason });
    expect(calls.header).toBe(0);
    expect(calls.exists).toEqual([]);
  });

  it("rechaza con invalid-signature sin consultar el destino", async () => {
    const { ports: p, calls } = ports({ header: new Uint8Array(12) });
    const outcome = await validateObject(baseObject, p);
    expect(outcome).toEqual({ kind: "reject", reason: "invalid-signature" });
    expect(calls.exists).toEqual([]);
  });

  it("omite si el resumen existe, con etag, tamaño y fecha distintos", async () => {
    const { ports: p, calls } = ports({ summaryExists: true });
    const changed = {
      ...baseObject,
      etag: "otro",
      sizeBytes: 5,
      submittedAt: "2030-01-01T00:00:00Z",
    };
    const outcome = await validateObject(changed, p);
    expect(outcome).toEqual({
      kind: "skip-already-summarized",
      summaryKey: buildSummaryKey(baseObject.key),
    });
    expect(calls.exists).toEqual([buildSummaryKey(baseObject.key)]);
  });

  it("propaga errores de infraestructura", async () => {
    const failing: SummaryRepository = {
      exists: async () => {
        throw new Error("boom");
      },
    };
    await expect(
      validateObject(baseObject, { inspector: ports().ports.inspector, summaries: failing }),
    ).rejects.toThrow("boom");
  });
});
