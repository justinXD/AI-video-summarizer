import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GithubOidcStack, type GithubOidcStackProps } from "../bootstrap/github-oidc-stack.ts";

const ENV = { account: "123456789012", region: "us-east-1" };
const BASE: GithubOidcStackProps = {
  env: ENV,
  githubOwner: "acme",
  githubRepo: "video-summarizer",
  githubEnvironment: "deploy",
};

function synth(props: GithubOidcStackProps = BASE): Template {
  return Template.fromStack(new GithubOidcStack(new cdk.App(), "Test", props));
}

describe("GithubOidcStack", () => {
  it("crea el proveedor OIDC de GitHub con audiencia sts.amazonaws.com", () => {
    synth().hasResourceProperties("AWS::IAM::OIDCProvider", {
      Url: "https://token.actions.githubusercontent.com",
      ClientIdList: ["sts.amazonaws.com"],
    });
  });

  it("restringe la confianza a aud y sub del repositorio y entorno, sin comodines", () => {
    const roles = synth().findResources("AWS::IAM::Role");
    const statement = Object.values(roles)[0].Properties.AssumeRolePolicyDocument.Statement[0];
    expect(statement.Action).toBe("sts:AssumeRoleWithWebIdentity");
    expect(statement.Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:acme/video-summarizer:environment:deploy",
      },
    });
    expect(JSON.stringify(statement.Condition)).not.toContain("*");
  });

  it("solo permite sts:AssumeRole sobre los cuatro roles de bootstrap de CDK", () => {
    const policies = synth().findResources("AWS::IAM::Policy");
    const statements = Object.values(policies).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement,
    );
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe("sts:AssumeRole");
    expect(statements[0].Resource).toHaveLength(4);
    const serialized = JSON.stringify(statements[0].Resource);
    for (const kind of ["deploy", "file-publishing", "image-publishing", "lookup"]) {
      expect(serialized).toContain(`cdk-hnb659fds-${kind}-role-`);
    }
    expect(serialized).not.toContain('"*"');
  });

  it("reutiliza un proveedor existente sin crear otro", () => {
    const arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com";
    synth({ ...BASE, existingOidcProviderArn: arn }).resourceCountIs("AWS::IAM::OIDCProvider", 0);
  });

  it("no crea usuarios ni claves de acceso de larga duración", () => {
    const template = synth();
    template.resourceCountIs("AWS::IAM::User", 0);
    template.resourceCountIs("AWS::IAM::AccessKey", 0);
  });

  it.each([
    { githubOwner: "acme/*" },
    { githubRepo: "repo:*" },
    { githubEnvironment: "*" },
    { cdkQualifier: "bad-qualifier" },
  ])("rechaza parámetros no válidos %o", (override) => {
    expect(() => synth({ ...BASE, ...override })).toThrow(/no válido/);
  });
});
