/** Stack de bootstrap con el rol OIDC de GitHub Actions. */

import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

/** Emisor OIDC de GitHub Actions. */
export const GITHUB_OIDC_ISSUER = "token.actions.githubusercontent.com";
/** Audiencia que `aws-actions/configure-aws-credentials` solicita por defecto. */
export const GITHUB_OIDC_AUDIENCE = "sts.amazonaws.com";
/** Calificador por defecto de `cdk bootstrap`. */
export const DEFAULT_CDK_QUALIFIER = "hnb659fds";
/** Roles creados por `cdk bootstrap` que el rol de despliegue puede asumir. */
export const CDK_BOOTSTRAP_ROLE_KINDS = [
  "deploy-role",
  "file-publishing-role",
  "image-publishing-role",
  "lookup-role",
] as const;

const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_ENVIRONMENT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const CDK_QUALIFIER_PATTERN = /^[A-Za-z0-9]{1,10}$/;

/** Propiedades del stack OIDC. */
export interface GithubOidcStackProps extends cdk.StackProps {
  /** Organización o usuario propietario del repositorio (sin comodines). */
  readonly githubOwner: string;
  /** Nombre del repositorio (sin comodines). */
  readonly githubRepo: string;
  /** Entorno de GitHub Actions desde el que se permite asumir el rol. */
  readonly githubEnvironment: string;
  /** Calificador de `cdk bootstrap`. Por defecto `hnb659fds`. */
  readonly cdkQualifier?: string;
  /**
   * ARN de un proveedor OIDC de GitHub ya existente en la cuenta. IAM admite un solo
   * proveedor por URL; si existe, se reutiliza en lugar de crear otro.
   */
  readonly existingOidcProviderArn?: string;
}

/**
 * Stack de bootstrap (se despliega una sola vez, manualmente, por un administrador).
 *
 * Crea el proveedor OIDC de GitHub y un rol de despliegue asumible solo por
 * `repo:<owner>/<repo>:environment:<environment>` con audiencia `sts.amazonaws.com`.
 * El rol solo puede asumir los roles de bootstrap de CDK; no tiene permisos directos
 * sobre recursos ni usa credenciales de larga duración.
 */
export class GithubOidcStack extends cdk.Stack {
  public readonly deployRole: iam.Role;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Repositorio, entorno y demás parámetros.
   */
  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);

    const { githubOwner, githubRepo, githubEnvironment } = props;
    const qualifier = props.cdkQualifier ?? DEFAULT_CDK_QUALIFIER;
    assertMatches("githubOwner", githubOwner, GITHUB_OWNER_PATTERN);
    assertMatches("githubRepo", githubRepo, GITHUB_REPO_PATTERN);
    assertMatches("githubEnvironment", githubEnvironment, GITHUB_ENVIRONMENT_PATTERN);
    assertMatches("cdkQualifier", qualifier, CDK_QUALIFIER_PATTERN);

    const providerArn =
      props.existingOidcProviderArn ??
      new iam.OidcProviderNative(this, "GithubOidcProvider", {
        url: `https://${GITHUB_OIDC_ISSUER}`,
        clientIds: [GITHUB_OIDC_AUDIENCE],
      }).oidcProviderArn;

    this.deployRole = new iam.Role(this, "GithubDeployRole", {
      description: `Despliegue desde GitHub Actions (${githubOwner}/${githubRepo}, entorno ${githubEnvironment})`,
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC_ISSUER}:aud`]: GITHUB_OIDC_AUDIENCE,
          [`${GITHUB_OIDC_ISSUER}:sub`]: `repo:${githubOwner}/${githubRepo}:environment:${githubEnvironment}`,
        },
      }),
    });

    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeCdkBootstrapRoles",
        actions: ["sts:AssumeRole"],
        resources: CDK_BOOTSTRAP_ROLE_KINDS.map(
          (kind) =>
            `arn:${this.partition}:iam::${this.account}:role/cdk-${qualifier}-${kind}-${this.account}-${this.region}`,
        ),
      }),
    );

    new cdk.CfnOutput(this, "DeployRoleArn", {
      value: this.deployRole.roleArn,
      description: "Valor de role-to-assume en el workflow de despliegue",
    });
  }
}

function assertMatches(name: string, value: string, pattern: RegExp): void {
  if (!pattern.test(value)) {
    throw new Error(`Valor no válido para ${name}: "${value}"`);
  }
}
