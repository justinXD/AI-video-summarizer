#!/usr/bin/env node
/** Punto de entrada de la app CDK: resuelve la configuración, crea el stack y aplica cdk-nag. */

import * as cdk from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import {
  CONFIG_CONTEXT_KEYS,
  resolveConfig,
  type RawConfig,
  type VideoSummarizerConfig,
} from "../lib/config.ts";
import { ConfigValidationError } from "../src/shared/errors.ts";
import { applyNagSuppressions } from "../lib/nag-suppressions.ts";
import { STACK_NAME, VideoSummarizerStack } from "../lib/video-summarizer-stack.ts";

/** Región única y fija del despliegue (Requirement 14.3). */
const DEPLOYMENT_REGION = "us-east-1";

/**
 * Reads every recognised config key from the CDK context (`-c key=value` or `cdk.json`).
 * Absent keys are left out so `resolveConfig` applies its defaults.
 */
function readConfigFromContext(app: cdk.App): RawConfig {
  const raw: Record<string, unknown> = {};
  for (const key of CONFIG_CONTEXT_KEYS) {
    const value: unknown = app.node.tryGetContext(key);
    if (value !== undefined) {
      raw[key] = value;
    }
  }
  return raw;
}

const app = new cdk.App();

// cdk-nag: los hallazgos de AwsSolutions no suprimidos son errores y hacen fallar `cdk synth`.
cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

// `resolveConfig` throws a ConfigValidationError listing every broken rule, which makes
// `cdk synth` fail before any resource is created (for example, an invalid secret name).
let config: VideoSummarizerConfig;
try {
  config = resolveConfig(readConfigFromContext(app));
} catch (error) {
  if (error instanceof ConfigValidationError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

/** Cuenta y región del despliegue. Un solo stack, sin stages ni sufijos por entorno. */
export const deploymentEnv: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: DEPLOYMENT_REGION,
};

const stack = new VideoSummarizerStack(app, STACK_NAME, { env: deploymentEnv, config });
applyNagSuppressions(stack);

app.synth();
