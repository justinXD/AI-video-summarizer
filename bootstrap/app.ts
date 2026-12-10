#!/usr/bin/env node
/**
 * App CDK independiente del bootstrap OIDC (separada de `bin/app.ts`).
 *
 * Uso (una sola vez, por un administrador):
 *   npx cdk deploy --app "npx tsx bootstrap/app.ts" GithubOidcStack \
 *     -c githubOwner=<ORG> -c githubRepo=<REPO> -c githubEnvironment=deploy \
 *     [-c cdkQualifier=hnb659fds] [-c existingOidcProviderArn=<ARN>]
 */
import * as cdk from "aws-cdk-lib";
import { GithubOidcStack } from "./github-oidc-stack.ts";

/** Misma región fija que el stack principal (Requirement 14.3). */
const DEPLOYMENT_REGION = "us-east-1";

const app = new cdk.App();

function requiredContext(key: string): string {
  const value: unknown = app.node.tryGetContext(key);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Falta el parámetro de contexto obligatorio: -c ${key}=<valor>`);
  }
  return value;
}

function optionalContext(key: string): string | undefined {
  const value: unknown = app.node.tryGetContext(key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

new GithubOidcStack(app, "GithubOidcStack", {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: DEPLOYMENT_REGION },
  githubOwner: requiredContext("githubOwner"),
  githubRepo: requiredContext("githubRepo"),
  githubEnvironment: requiredContext("githubEnvironment"),
  cdkQualifier: optionalContext("cdkQualifier"),
  existingOidcProviderArn: optionalContext("existingOidcProviderArn"),
});

app.synth();
