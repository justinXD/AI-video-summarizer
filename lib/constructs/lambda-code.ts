/**
 * Staging of the Lambda code package: TypeScript sources shipped as-is (no transpilation).
 *
 * The `nodejs24.x` runtime executes `.ts` files through Node's native type stripping, but the
 * Lambda loader cannot resolve a `.ts` file as the handler module. The package therefore
 * contains, next to the untouched `.ts` sources:
 * - `package.json` with `{"type":"module"}` (otherwise Node treats `.ts` as CommonJS and the
 *   named export is not found);
 * - one generated shim `src/lambdas/<name>/index.mjs` per function that re-exports the handler.
 *
 * Shims are generated here and never versioned. The staged directory is deterministic
 * (sorted, content-only), so the CDK asset hash does not change unless the code changes.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/** Contents of the package-level `package.json` (makes Node load the `.ts` files as ESM). */
export const LAMBDA_PACKAGE_JSON = '{"type":"module"}\n';

/** Directory (relative to the project root, git-ignored) where the package is staged. */
export const LAMBDA_STAGING_DIR = path.join(".lambda-staging", "code");

/** Source files shipped with the package, relative to the project root. */
const SHIPPED_SOURCE_DIRS = ["src"];
const SHIPPED_SOURCE_FILES = [path.join("lib", "config.ts")];
const TEST_FILE_SUFFIX = ".test.ts";

/** Handler string for a function directory, e.g. `src/lambdas/check-queue-drained/index.handler`. */
export function lambdaHandlerPath(functionDirectory: string): string {
  return `src/lambdas/${functionDirectory}/index.handler`;
}

/** Content of the generated shim; relative imports in `.ts` files must carry the extension. */
export function buildShimSource(): string {
  return 'export { handler } from "./handler.ts";\n';
}

function listShippedSources(projectRoot: string, relativeDir: string): string[] {
  const found: string[] = [];
  const entries = readdirSync(path.join(projectRoot, relativeDir), { withFileTypes: true });
  for (const entry of entries) {
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listShippedSources(projectRoot, relativePath));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(TEST_FILE_SUFFIX)) {
      found.push(relativePath);
    }
  }
  return found;
}

/**
 * Builds the in-memory file map of the Lambda package.
 *
 * @param projectRoot Absolute path of the repository root.
 * @param functionDirectories Directory names under `src/lambdas` that need a shim.
 * @returns Package-relative POSIX path -> file content, ordered by path.
 */
export function collectLambdaPackageFiles(
  projectRoot: string,
  functionDirectories: readonly string[],
): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  const sourcePaths = [
    ...SHIPPED_SOURCE_DIRS.flatMap((dir) => listShippedSources(projectRoot, dir)),
    ...SHIPPED_SOURCE_FILES,
  ];
  for (const sourcePath of sourcePaths) {
    files.set(
      sourcePath.split(path.sep).join("/"),
      readFileSync(path.join(projectRoot, sourcePath), "utf8"),
    );
  }
  files.set("package.json", LAMBDA_PACKAGE_JSON);
  for (const directory of functionDirectories) {
    files.set(`src/lambdas/${directory}/index.mjs`, buildShimSource());
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function listStagedFiles(directory: string, prefix = ""): string[] {
  const staged: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      staged.push(...listStagedFiles(path.join(directory, entry.name), relativePath));
    } else {
      staged.push(relativePath);
    }
  }
  return staged;
}

function writeIfChanged(target: string, content: string, scratchDir: string): void {
  try {
    if (readFileSync(target, "utf8") === content) return;
  } catch {
    // Missing file: fall through and create it.
  }
  mkdirSync(path.dirname(target), { recursive: true });
  // Atomic replace through a scratch dir outside the asset, so parallel synths never see
  // partial files or temporary names inside the directory that CDK hashes.
  const scratchFile = path.join(scratchDir, randomUUID());
  writeFileSync(scratchFile, content);
  renameSync(scratchFile, target);
}

/**
 * Materialises the Lambda package in `<projectRoot>/.lambda-staging/code` and returns that
 * directory for `lambda.Code.fromAsset`.
 *
 * Idempotent and safe to run concurrently (tests synthesise in parallel): files are rewritten
 * only when their content changes and files that are no longer part of the package are removed.
 *
 * @param projectRoot Absolute path of the repository root.
 * @param functionDirectories Directory names under `src/lambdas` that need a shim.
 * @returns Absolute path of the staged directory.
 */
export function stageLambdaCode(
  projectRoot: string,
  functionDirectories: readonly string[],
): string {
  const stagingDir = path.join(projectRoot, LAMBDA_STAGING_DIR);
  const scratchDir = path.join(projectRoot, ".lambda-staging", "scratch");
  mkdirSync(stagingDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });

  const files = collectLambdaPackageFiles(projectRoot, functionDirectories);
  for (const [relativePath, content] of files) {
    writeIfChanged(path.join(stagingDir, relativePath), content, scratchDir);
  }
  for (const stale of listStagedFiles(stagingDir)) {
    if (!files.has(stale)) rmSync(path.join(stagingDir, stale), { force: true });
  }
  return stagingDir;
}

/** Stable digest of the package contents (used by tests to assert determinism). */
export function digestLambdaPackage(files: ReadonlyMap<string, string>): string {
  const hash = createHash("sha256");
  for (const [relativePath, content] of files) hash.update(`${relativePath}\0${content}\0`);
  return hash.digest("hex");
}
