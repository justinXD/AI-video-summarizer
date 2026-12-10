import { describe, expect, it } from "vitest";
import { buildBedrockInvokeStatements } from "./bedrock-policy.ts";
import { CONFIG_DEFAULTS, DEFAULT_MODEL_ID } from "./config.ts";

const ACCOUNT = "123456789012";
const PROFILE_ARN = `arn:aws:bedrock:us-east-1:${ACCOUNT}:inference-profile/${DEFAULT_MODEL_ID}`;
const BASE_ID = DEFAULT_MODEL_ID.slice("us.".length);

const baseInput = {
  accountId: ACCOUNT,
  homeRegion: "us-east-1",
  profileIds: [DEFAULT_MODEL_ID, DEFAULT_MODEL_ID],
  destinationRegions: CONFIG_DEFAULTS.destinationRegions,
};

describe("buildBedrockInvokeStatements", () => {
  it("emits the profile ARN and one foundation model ARN per destination region", () => {
    const [profileStatement, modelStatement] = buildBedrockInvokeStatements(baseInput);

    expect(profileStatement.Resource).toBe(PROFILE_ARN);
    expect(modelStatement.Resource).toEqual([
      `arn:aws:bedrock:us-east-1::foundation-model/${BASE_ID}`,
      `arn:aws:bedrock:us-east-2::foundation-model/${BASE_ID}`,
      `arn:aws:bedrock:us-west-2::foundation-model/${BASE_ID}`,
    ]);
  });

  it("restricts model ARNs with the bedrock:InferenceProfileArn condition", () => {
    const [, modelStatement] = buildBedrockInvokeStatements(baseInput);

    expect(modelStatement.Condition).toEqual({
      StringEquals: { "bedrock:InferenceProfileArn": PROFILE_ARN },
    });
  });

  it("grants only bedrock:InvokeModel", () => {
    const statements = buildBedrockInvokeStatements(baseInput);

    for (const statement of statements) {
      expect(statement.Action).toBe("bedrock:InvokeModel");
    }
    expect(JSON.stringify(statements)).not.toContain("InvokeModelWithResponseStream");
  });

  it("removes duplicate ARNs when map and reduce share a profile or regions repeat", () => {
    const statements = buildBedrockInvokeStatements({
      ...baseInput,
      destinationRegions: ["us-east-1", "us-east-1", "us-west-2"],
    });
    const resources = statements.flatMap((s) => [s.Resource].flat());

    expect(new Set(resources).size).toBe(resources.length);
    expect(resources).toHaveLength(3);
  });

  it("adds ARNs for a second distinct profile", () => {
    const other = "us.anthropic.claude-sonnet-4-6-v1:0";
    const [profileStatement, modelStatement] = buildBedrockInvokeStatements({
      ...baseInput,
      profileIds: [DEFAULT_MODEL_ID, other],
    });

    expect(profileStatement.Resource).toHaveLength(2);
    expect(modelStatement.Resource).toHaveLength(6);
    expect(modelStatement.Condition?.StringEquals["bedrock:InferenceProfileArn"]).toHaveLength(2);
  });

  it("never contains wildcards", () => {
    expect(JSON.stringify(buildBedrockInvokeStatements(baseInput))).not.toContain("*");
  });

  it.each([
    ["wildcard region", { destinationRegions: ["us-*"] }],
    ["wildcard profile", { profileIds: ["us.anthropic.*"] }],
    ["non-us profile", { profileIds: ["global.anthropic.claude-haiku-4-5-20251001-v1:0"] }],
    ["no profiles", { profileIds: [] }],
    ["no regions", { destinationRegions: [] }],
    ["empty account", { accountId: "" }],
  ])("rejects %s", (_name, override) => {
    expect(() => buildBedrockInvokeStatements({ ...baseInput, ...override })).toThrow();
  });
});
