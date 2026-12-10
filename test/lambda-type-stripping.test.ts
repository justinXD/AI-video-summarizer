import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { checkLambdaTypeStripping } from "../scripts/check-lambda-ts.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const IMPORT_TIMEOUT_MS = 120_000;

describe("Lambda TypeScript under Node native type stripping", () => {
  it(
    "every handler module imports in a plain node process (erasable syntax only)",
    () => {
      const results = checkLambdaTypeStripping(PROJECT_ROOT);
      expect(results).toHaveLength(3);
      const failures = results.filter((result) => !result.ok);
      expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
    },
    IMPORT_TIMEOUT_MS,
  );
});
