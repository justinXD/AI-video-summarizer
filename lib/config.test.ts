import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConfigValidationError } from "../src/shared/errors.ts";
import { CONFIG_DEFAULTS, DEFAULT_MODEL_ID, resolveConfig } from "./config.ts";

describe("resolveConfig", () => {
  it("applies defaults when the context is empty", () => {
    const config = resolveConfig({});
    expect(config.mapModelId).toBe(DEFAULT_MODEL_ID);
    expect(config.reduceModelId).toBe(DEFAULT_MODEL_ID);
    expect(config.quietPeriodSeconds).toBe(600);
    expect(config.maxRechecks).toBe(6);
    expect(config.bedrock.destinationRegions).toEqual(["us-east-1", "us-east-2", "us-west-2"]);
    expect(config.transcribe.languageCode).toBe("es-US");
    expect(config.summarizer).toEqual({
      mapConcurrency: 3,
      singlePassMaxTokens: 6000,
      deadlineSafetyMs: 60000,
      mapMaxOutputTokens: 4000,
      reduceMaxOutputTokens: 16000,
    });
    expect(config.notificationEmailSecretName).toBe("video-summarizer/notification-email");
    expect(config.notificationEmailSecretKey).toBe("email");
  });

  it("accepts custom output token limits and rejects values outside 1000-60000", () => {
    expect(
      resolveConfig({ mapMaxOutputTokens: "8000", reduceMaxOutputTokens: 32000 }).summarizer,
    ).toMatchObject({ mapMaxOutputTokens: 8000, reduceMaxOutputTokens: 32000 });
    for (const key of ["mapMaxOutputTokens", "reduceMaxOutputTokens"]) {
      for (const invalid of [999, 60_001, 1.5, "abc", -5]) {
        expect(() => resolveConfig({ [key]: invalid })).toThrow(ConfigValidationError);
      }
    }
  });
  it("accepts a custom notification secret key and rejects invalid ones", () => {
    expect(resolveConfig({ notificationEmailSecretKey: " mail.addr-1_x " })).toMatchObject({
      notificationEmailSecretKey: "mail.addr-1_x",
    });
    for (const invalid of ["a:b", "has space", "k}}", "a".repeat(65), 5]) {
      expect(() => resolveConfig({ notificationEmailSecretKey: invalid })).toThrow(
        ConfigValidationError,
      );
    }
  });

  it("accepts a custom notification secret name and rejects invalid ones", () => {
    expect(resolveConfig({ notificationEmailSecretName: " team/notify.v2 " })).toMatchObject({
      notificationEmailSecretName: "team/notify.v2",
    });
    for (const invalid of [
      "has space",
      "arn:aws:secretsmanager:us-east-1:1:secret:x",
      "a".repeat(513),
      5,
    ]) {
      expect(() => resolveConfig({ notificationEmailSecretName: invalid })).toThrow(
        ConfigValidationError,
      );
    }
  });

  it("accepts numeric strings and comma-separated regions from CDK context", () => {
    const config = resolveConfig({
      quietPeriodSeconds: "300",
      maxRechecks: "3",
      destinationRegions: "us-east-1, us-west-2, us-west-2",
    });
    expect(config.quietPeriodSeconds).toBe(300);
    expect(config.maxRechecks).toBe(3);
    expect(config.bedrock.destinationRegions).toEqual(["us-east-1", "us-west-2"]);
  });

  it("rejects global. model IDs in either phase", () => {
    const globalId = "global.anthropic.claude-haiku-4-5-20251001-v1:0";
    expect(() => resolveConfig({ mapModelId: globalId })).toThrow(/global\./);
    expect(() => resolveConfig({ reduceModelId: globalId })).toThrow(/global\./);
  });

  it("rejects model IDs without the us. prefix", () => {
    expect(() =>
      resolveConfig({
        mapModelId: "anthropic.claude-haiku-4-5-20251001-v1:0",
      }),
    ).toThrow(/us\./);
  });

  it("reports every violated rule at once", () => {
    try {
      resolveConfig({ mapConcurrency: 0, maxRechecks: 7, destinationRegions: ["eu-west-1"] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigValidationError);
      expect((error as ConfigValidationError).issues).toHaveLength(3);
    }
  });

  it("exposes immutable defaults", () => {
    expect(CONFIG_DEFAULTS.quietPeriodSeconds).toBe(600);
    expect(Object.isFrozen(resolveConfig({}))).toBe(true);
  });

  it("property: any model ID with the global. prefix is rejected", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9.:-]{3,60}$/), (suffix) => {
        expect(() => resolveConfig({ mapModelId: `global.${suffix}` })).toThrow(
          ConfigValidationError,
        );
      }),
      { numRuns: 100 },
    );
  });
});
