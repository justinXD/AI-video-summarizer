/**
 * Verifies that the Lambda package runs under Node's native type stripping.
 *
 * Stages the same package that `cdk synth` ships (`stageLambdaCode`) and, for every function,
 * imports its generated `index.mjs` shim in a plain `node` child process (no tsx, no
 * transpilation). Any non-erasable syntax (enums, namespaces, parameter properties), any
 * relative import without the `.ts` extension or any value import of a type fails the import.
 *
 * Usage: `npm run check:lambda-ts` (this script is itself plain erasable TypeScript).
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { LAMBDA_FUNCTION_DIRECTORIES } from "../lib/constructs/lambdas.ts";
import { stageLambdaCode } from "../lib/constructs/lambda-code.ts";

const IMPORT_TIMEOUT_MS = 60_000;

/** Result of importing one function's handler module. */
export interface LambdaImportResult {
  readonly functionDirectory: string;
  readonly ok: boolean;
  readonly output: string;
}

/**
 * Imports every function's `index.mjs` shim with a real `node` process.
 *
 * @param projectRoot Absolute path of the repository root.
 * @returns One result per function; `ok` is true when `handler` is an exported function.
 */
export function checkLambdaTypeStripping(projectRoot: string): LambdaImportResult[] {
  const stagingDir = stageLambdaCode(projectRoot, LAMBDA_FUNCTION_DIRECTORIES);
  return LAMBDA_FUNCTION_DIRECTORIES.map((functionDirectory) => {
    const shim = `./src/lambdas/${functionDirectory}/index.mjs`;
    const script = `const m = await import(${JSON.stringify(shim)}); if (typeof m.handler !== "function") throw new Error("handler is not a function");`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: stagingDir,
      // Minimal environment: no NODE_OPTIONS (so no tsx loader) and no AWS credentials.
      env: { PATH: process.env.PATH ?? "", AWS_REGION: "us-east-1" },
      encoding: "utf8",
      timeout: IMPORT_TIMEOUT_MS,
    });
    return {
      functionDirectory,
      ok: result.status === 0,
      output: `${result.stdout}${result.stderr}`.trim(),
    };
  });
}

if (import.meta.main) {
  const projectRoot = path.resolve(import.meta.dirname, "..");
  const results = checkLambdaTypeStripping(projectRoot);
  for (const { functionDirectory, ok, output } of results) {
    console.log(`${ok ? "OK  " : "FAIL"} ${functionDirectory}${ok ? "" : `\n${output}`}`);
  }
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}
