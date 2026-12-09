import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AWS_REGION,
  getBedrockRuntimeClient,
  getDynamoDocumentClient,
  getS3Client,
  getSchedulerClient,
  getSnsClient,
  getSqsClient,
} from "./aws-clients.js";

describe("aws-clients", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fija la región a us-east-1 aunque el entorno indique otra", async () => {
    vi.stubEnv("AWS_REGION", "eu-west-1");
    vi.stubEnv("AWS_DEFAULT_REGION", "eu-west-1");
    const clients = [
      getS3Client(),
      getSqsClient(),
      getSnsClient(),
      getSchedulerClient(),
      getBedrockRuntimeClient(),
      getDynamoDocumentClient(),
    ];
    expect(AWS_REGION).toBe("us-east-1");
    for (const client of clients) {
      const region = await client.config.region();
      expect(region).toBe("us-east-1");
    }
  });

  it("reutiliza la misma instancia entre llamadas", () => {
    expect(getS3Client()).toBe(getS3Client());
    expect(getDynamoDocumentClient()).toBe(getDynamoDocumentClient());
  });
});
