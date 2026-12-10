import { describe, expect, it } from "vitest";
import {
  hasFtypSignature,
  validateExtension,
  validateKey,
  validateKeyAndSize,
  validateSignature,
  validateSize,
} from "./validators.ts";

const GIB = 1024 ** 3;
const TWO_GIB = 2 * GIB;

/** Construye una cabecera MP4 mínima: 4 bytes de tamaño de caja y luego el tipo indicado. */
function header(type: string, totalLength = 12): Uint8Array {
  const bytes = new Uint8Array(totalLength);
  bytes.set([0x00, 0x00, 0x00, 0x18], 0);
  bytes.set(
    Array.from(type, (char) => char.charCodeAt(0)),
    4,
  );
  return bytes;
}

describe("validateExtension", () => {
  it.each(["a.mp4", "a.MP4", "a.Mp4", "dir/talk.mP4"])("accepts %s", (key) => {
    expect(validateExtension(key)).toBeNull();
  });

  it.each(["a.mov", "a.mp4.txt", "a.mp3", "a", "a.mp4 ", "mp4"])("rejects %s", (key) => {
    expect(validateExtension(key)).toBe("invalid-extension");
  });
});

describe("validateKey", () => {
  it("accepts keys with spaces, folders, dots, dashes and parentheses", () => {
    expect(validateKey("seminars/Talk 1 (final)-v2.mp4")).toBeNull();
    expect(validateKey("a b.mp4")).toBeNull();
  });

  it.each(["../a.mp4", "a/../b.mp4", "a..b.mp4", "a/..", "...mp4"])(
    "rejects keys containing '..': %s",
    (key) => {
      expect(validateKey(key)).toBe("invalid-key");
    },
  );

  it("accepts a single dot segment", () => {
    expect(validateKey("a/./b.mp4")).toBeNull();
  });

  it.each(["a\tb.mp4", "a\nb.mp4", "ñandú.mp4", "a*b.mp4", "a;b.mp4", "a\\b.mp4", "a%20b.mp4"])(
    "rejects characters outside the allow-list: %j",
    (key) => {
      expect(validateKey(key)).toBe("invalid-key");
    },
  );

  it("rejects the empty key", () => {
    expect(validateKey("")).toBe("invalid-key");
  });

  it("enforces the 900-character length limit", () => {
    expect(validateKey(`${"a".repeat(896)}.mp4`)).toBeNull();
    expect(validateKey(`${"a".repeat(897)}.mp4`)).toBe("invalid-key");
  });
});

describe("validateSize", () => {
  it("rejects 0 bytes as empty-object", () => {
    expect(validateSize(0)).toBe("empty-object");
  });

  it("accepts 1 byte and exactly 2 GiB", () => {
    expect(validateSize(1)).toBeNull();
    expect(validateSize(TWO_GIB)).toBeNull();
  });

  it("rejects 2 GiB + 1 as too-large", () => {
    expect(validateSize(TWO_GIB + 1)).toBe("too-large");
  });

  it.each([-1, 1.5, Number.NaN])("treats unusable size %s as empty-object", (size) => {
    expect(validateSize(size)).toBe("empty-object");
  });
});

describe("hasFtypSignature / validateSignature", () => {
  it("accepts ftyp at bytes 4 to 8", () => {
    expect(hasFtypSignature(header("ftyp"))).toBe(true);
    expect(validateSignature(header("ftyp"))).toBeNull();
  });

  it("accepts a header longer than 8 bytes", () => {
    expect(validateSignature(header("ftyp", 64))).toBeNull();
  });

  it("rejects a different box type", () => {
    expect(validateSignature(header("moov"))).toBe("invalid-signature");
  });

  it("rejects ftyp located at the wrong offset", () => {
    const shifted = new Uint8Array(12);
    shifted.set([0x66, 0x74, 0x79, 0x70], 0);
    expect(validateSignature(shifted)).toBe("invalid-signature");
  });

  it("rejects headers shorter than 8 bytes, including empty", () => {
    expect(validateSignature(new Uint8Array(0))).toBe("invalid-signature");
    expect(validateSignature(header("ftyp").slice(0, 7))).toBe("invalid-signature");
  });
});

describe("validateKeyAndSize", () => {
  it("returns null for a valid key and size", () => {
    expect(validateKeyAndSize("talk 1.mp4", 1)).toBeNull();
  });

  it("reports the first failure in order: key, extension, size", () => {
    expect(validateKeyAndSize("../a.mov", 0)).toBe("invalid-key");
    expect(validateKeyAndSize("a.mov", 0)).toBe("invalid-extension");
    expect(validateKeyAndSize("a.mp4", 0)).toBe("empty-object");
    expect(validateKeyAndSize("a.mp4", TWO_GIB + 1)).toBe("too-large");
  });
});
