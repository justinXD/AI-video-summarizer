import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildShimSource,
  collectLambdaPackageFiles,
  digestLambdaPackage,
  lambdaHandlerPath,
  LAMBDA_PACKAGE_JSON,
} from "./lambda-code.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
const FUNCTIONS = ["validate-and-enqueue", "summarize-transcript", "check-queue-drained"];

describe("lambda-code", () => {
  const files = collectLambdaPackageFiles(PROJECT_ROOT, FUNCTIONS);

  it("builds handler paths and shims", () => {
    expect(lambdaHandlerPath("check-queue-drained")).toBe(
      "src/lambdas/check-queue-drained/index.handler",
    );
    expect(buildShimSource()).toBe('export { handler } from "./handler.ts";\n');
  });

  it("ships sources and config, never tests", () => {
    expect(files.get("package.json")).toBe(LAMBDA_PACKAGE_JSON);
    expect(files.has("lib/config.ts")).toBe(true);
    expect(files.has("src/shared/logger.ts")).toBe(true);
    expect([...files.keys()].filter((name) => name.includes(".test."))).toEqual([]);
    expect([...files.keys()].filter((name) => name.endsWith("index.mjs"))).toHaveLength(3);
  });

  it("is deterministic and ordered", () => {
    const again = collectLambdaPackageFiles(PROJECT_ROOT, FUNCTIONS);
    expect(digestLambdaPackage(again)).toBe(digestLambdaPackage(files));
    const names = [...files.keys()];
    expect(names).toEqual([...names].sort());
  });
});
