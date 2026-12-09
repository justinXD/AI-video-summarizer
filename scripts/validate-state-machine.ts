/**
 * Valida la definición ASL sintetizada con la API `ValidateStateMachineDefinition` (comprobación
 * manual, opcional; no forma parte de la CI porque necesita credenciales de AWS).
 *
 * Uso (tras `npx cdk synth`):
 *   AWS_PROFILE=<PERFIL_LOCAL> npx tsx scripts/validate-state-machine.ts [ruta-a-template.json]
 *
 * Los tokens de CloudFormation (`Ref`, `Fn::GetAtt`, ...) de la definición se sustituyen por un
 * ARN ficticio válido; la API solo comprueba la sintaxis y la semántica de la definición.
 * Termina con código 1 si hay diagnósticos de severidad ERROR. Sin efectos sobre la cuenta.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DEFAULT_TEMPLATE = "cdk.out/VideoSummarizerStack.template.json";
const PLACEHOLDER_ARN = "arn:aws:lambda:us-east-1:123456789012:function:placeholder";
const REGION = "us-east-1";

interface Diagnostic {
  severity: string;
  code: string;
  message: string;
  location?: string;
}

interface ValidationResult {
  result: "OK" | "FAIL";
  diagnostics: Diagnostic[];
}

type TemplateJson = {
  Resources: Record<string, { Type: string; Properties: { DefinitionString?: unknown } }>;
};

/** Devuelve la definición con los tokens sustituidos por un ARN ficticio. */
function resolveDefinition(definition: unknown): string {
  if (typeof definition === "string") return definition;
  const parts = (definition as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
  const [separator, items] = parts;
  return items.map((item) => (typeof item === "string" ? item : PLACEHOLDER_ARN)).join(separator);
}

function main(): void {
  const templatePath = process.argv[2] ?? DEFAULT_TEMPLATE;
  const template = JSON.parse(readFileSync(templatePath, "utf8")) as TemplateJson;
  const machines = Object.values(template.Resources).filter(
    (resource) => resource.Type === "AWS::StepFunctions::StateMachine",
  );
  if (machines.length === 0) throw new Error(`No hay StateMachine en ${templatePath}`);

  let hasErrors = false;
  for (const machine of machines) {
    const definition = resolveDefinition(machine.Properties.DefinitionString);
    const output = execFileSync(
      "aws",
      [
        "stepfunctions",
        "validate-state-machine-definition",
        "--region",
        REGION,
        "--type",
        "STANDARD",
        "--definition",
        definition,
        "--output",
        "json",
      ],
      { encoding: "utf8" },
    );
    const { result, diagnostics } = JSON.parse(output) as ValidationResult;
    console.log(`Resultado: ${result}`);
    for (const diagnostic of diagnostics) {
      console.log(
        `[${diagnostic.severity}] ${diagnostic.code} ${diagnostic.location ?? ""}: ${diagnostic.message}`,
      );
    }
    hasErrors ||= diagnostics.some((diagnostic) => diagnostic.severity === "ERROR");
  }
  process.exitCode = hasErrors ? 1 : 0;
}

main();
