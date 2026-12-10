/** Funciones Lambda del flujo, con roles de mínimo privilegio. */

import * as path from "node:path";
import { ArnFormat, Duration, Stack } from "aws-cdk-lib";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as destinations from "aws-cdk-lib/aws-lambda-destinations";
import * as logs from "aws-cdk-lib/aws-logs";
import type * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";
import { buildBedrockInvokeStatements } from "../bedrock-policy.ts";
import type { VideoSummarizerConfig } from "../config.ts";
import { lambdaHandlerPath, stageLambdaCode } from "./lambda-code.ts";
import { LOG_RETENTION } from "./log-retention.ts";
import type { StorageBuckets } from "./storage-buckets.ts";
import type { WorkQueues } from "./work-queues.ts";

/**
 * Node.js 24 runtime. The TypeScript sources run as-is through Node's native type stripping
 * (no transpilation); see `lambda-code.ts` for the package layout and the syntax restrictions.
 * `nodejs26.x` is the natural next step once `aws-cdk-lib` exposes it.
 */
export const LAMBDA_RUNTIME = lambda.Runtime.NODEJS_24_X;

/** Fixed name of `CheckQueueDrained`; see {@link buildCheckQueueDrainedArn}. */
export const CHECK_QUEUE_DRAINED_FUNCTION_NAME = "video-summarizer-check-queue-drained";

/** Timeout of `SummarizeTranscript` (Lambda maximum), Requirement 5.2. */
export const SUMMARIZE_TIMEOUT = Duration.seconds(900);
const VALIDATE_TIMEOUT = Duration.seconds(60);
const CHECK_TIMEOUT = Duration.seconds(60);
const SUMMARIZE_MEMORY_MB = 1024;
const SMALL_FUNCTION_MEMORY_MB = 256;
/** Asynchronous retries of `ValidateAndEnqueue` before the event goes to `validatorDlq`. */
export const VALIDATE_ASYNC_RETRY_ATTEMPTS = 2;

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
/** Directory names under `src/lambdas`, one per function (each gets a generated shim). */
export const LAMBDA_FUNCTION_DIRECTORIES = [
  "validate-and-enqueue",
  "summarize-transcript",
  "check-queue-drained",
] as const;
const TRANSCRIPTS_KEY_PATTERN = "transcripts/*";
const SUMMARIES_KEY_PATTERN = "summaries/*";

/**
 * ARN of `CheckQueueDrained`, computed from its fixed name without referencing the function.
 *
 * Why: the function must receive its own ARN (`SCHEDULER_TARGET_ARN`) and the Scheduler role
 * (task 10.7) needs this ARN for `lambda:InvokeFunction`, while the function needs the role ARN
 * (`SCHEDULER_ROLE_ARN`). Referencing the function resource from either side would create a
 * CloudFormation cycle, so both sides use this string instead.
 */
export function buildCheckQueueDrainedArn(scope: Construct): string {
  return Stack.of(scope).formatArn({
    service: "lambda",
    resource: "function",
    resourceName: CHECK_QUEUE_DRAINED_FUNCTION_NAME,
    arnFormat: ArnFormat.COLON_RESOURCE_NAME,
  });
}

/** Wiring owned by tasks 10.7/10.8, injected to avoid circular dependencies. */
export interface SchedulerWiring {
  /** Name of the schedule group (`video-summarizer-batch-close`, task 10.7). */
  readonly scheduleGroupName: string;
  /** ARN of the role EventBridge Scheduler assumes (task 10.7). */
  readonly schedulerRoleArn: string;
}

/** Recursos de los que dependen las Lambdas. */
export interface LambdasProps {
  readonly config: VideoSummarizerConfig;
  readonly encryptionKey: kms.IKey;
  readonly buckets: StorageBuckets;
  readonly queues: WorkQueues;
  readonly batchStateTable: dynamodb.ITable;
  /** `notifications` topic; `CheckQueueDrained` may publish only to it. */
  readonly notificationTopic: sns.ITopic;
  readonly scheduler: SchedulerWiring;
}

/**
 * The three Lambda functions (`ValidateAndEnqueue`, `SummarizeTranscript`,
 * `CheckQueueDrained`), each with its own least-privilege role, explicit log group
 * (retention `LOG_RETENTION`), a shared TypeScript code asset (no bundling) and environment taken from the config.
 *
 * Event wiring (S3 notification, state machine) is done by later tasks.
 */
export class Lambdas extends Construct {
  public readonly validateAndEnqueue: lambda.Function;
  public readonly summarizeTranscript: lambda.Function;
  public readonly checkQueueDrained: lambda.Function;
  private readonly code: lambda.Code;
  /** Same value as `buildCheckQueueDrainedArn`, for the Scheduler role and state machine. */
  public readonly checkQueueDrainedArn: string;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Recursos requeridos.
   */
  constructor(scope: Construct, id: string, props: LambdasProps) {
    super(scope, id);
    this.code = lambda.Code.fromAsset(stageLambdaCode(PROJECT_ROOT, LAMBDA_FUNCTION_DIRECTORIES));
    this.checkQueueDrainedArn = buildCheckQueueDrainedArn(this);
    this.validateAndEnqueue = this.createValidateAndEnqueue(props);
    this.summarizeTranscript = this.createSummarizeTranscript(props);
    this.checkQueueDrained = this.createCheckQueueDrained(props);
  }

  private createValidateAndEnqueue(props: LambdasProps): lambda.Function {
    const { config, buckets, queues, batchStateTable, scheduler } = props;
    const { role, logGroup } = this.createRole("ValidateAndEnqueue", props.encryptionKey);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [buckets.source.arnForObjects("*")],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [buckets.summaries.arnForObjects(SUMMARIES_KEY_PATTERN)],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [buckets.summaries.bucketArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sqs:SendMessage"],
        resources: [queues.workQueue.queueArn],
      }),
    );
    this.allowTable(role, batchStateTable, ["GetItem", "Query", "PutItem", "UpdateItem"]);
    this.allowScheduling(role, scheduler);

    return new lambda.Function(this, "ValidateAndEnqueue", {
      ...this.commonProps("validate-and-enqueue", role, logGroup),
      timeout: VALIDATE_TIMEOUT,
      memorySize: SMALL_FUNCTION_MEMORY_MB,
      retryAttempts: VALIDATE_ASYNC_RETRY_ATTEMPTS,
      onFailure: new destinations.SqsDestination(queues.validatorDlq),
      environment: {
        BATCH_STATE_TABLE_NAME: batchStateTable.tableName,
        WORK_QUEUE_URL: queues.workQueue.queueUrl,
        SUMMARIES_BUCKET_NAME: buckets.summaries.bucketName,
        QUIET_PERIOD_SECONDS: String(config.quietPeriodSeconds),
        MAX_RECHECKS: String(config.maxRechecks),
        SCHEDULE_GROUP_NAME: scheduler.scheduleGroupName,
        CHECK_QUEUE_DRAINED_ARN: this.checkQueueDrainedArn,
        SCHEDULER_ROLE_ARN: scheduler.schedulerRoleArn,
        VALIDATOR_DLQ_ARN: queues.validatorDlq.queueArn,
      },
    });
  }

  private createSummarizeTranscript(props: LambdasProps): lambda.Function {
    const { config, buckets } = props;
    const { role, logGroup } = this.createRole("SummarizeTranscript", props.encryptionKey);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [buckets.transcripts.arnForObjects(TRANSCRIPTS_KEY_PATTERN)],
      }),
    );
    // The writer uses a conditional PutObject; no read or list access to summaries is needed.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [buckets.summaries.arnForObjects(SUMMARIES_KEY_PATTERN)],
      }),
    );
    const stack = Stack.of(this);
    const bedrockStatements = buildBedrockInvokeStatements({
      accountId: stack.account,
      homeRegion: stack.region,
      profileIds: [config.mapModelId, config.reduceModelId],
      destinationRegions: config.bedrock.destinationRegions,
    });
    for (const statement of bedrockStatements) {
      role.addToPolicy(iam.PolicyStatement.fromJson(statement));
    }

    return new lambda.Function(this, "SummarizeTranscript", {
      ...this.commonProps("summarize-transcript", role, logGroup),
      timeout: SUMMARIZE_TIMEOUT,
      memorySize: SUMMARIZE_MEMORY_MB,
      // Invoked synchronously by Step Functions, which owns retries.
      retryAttempts: 0,
      environment: {
        TRANSCRIPTS_BUCKET: buckets.transcripts.bucketName,
        SUMMARIES_BUCKET: buckets.summaries.bucketName,
        MAP_MODEL_ID: config.mapModelId,
        REDUCE_MODEL_ID: config.reduceModelId,
        MAP_CONCURRENCY: String(config.summarizer.mapConcurrency),
        SINGLE_PASS_MAX_TOKENS: String(config.summarizer.singlePassMaxTokens),
        DEADLINE_SAFETY_MS: String(config.summarizer.deadlineSafetyMs),
        MAP_MAX_OUTPUT_TOKENS: String(config.summarizer.mapMaxOutputTokens),
        REDUCE_MAX_OUTPUT_TOKENS: String(config.summarizer.reduceMaxOutputTokens),
      },
    });
  }

  private createCheckQueueDrained(props: LambdasProps): lambda.Function {
    const { config, queues, batchStateTable, notificationTopic, scheduler } = props;
    const { role, logGroup } = this.createRole("CheckQueueDrained", props.encryptionKey);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sqs:GetQueueAttributes"],
        resources: [queues.workQueue.queueArn],
      }),
    );
    this.allowTable(role, batchStateTable, ["GetItem", "Query", "UpdateItem"]);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sns:Publish"],
        resources: [notificationTopic.topicArn],
      }),
    );
    this.allowScheduling(role, scheduler);

    return new lambda.Function(this, "CheckQueueDrained", {
      ...this.commonProps("check-queue-drained", role, logGroup),
      functionName: CHECK_QUEUE_DRAINED_FUNCTION_NAME,
      timeout: CHECK_TIMEOUT,
      memorySize: SMALL_FUNCTION_MEMORY_MB,
      environment: {
        BATCH_STATE_TABLE_NAME: batchStateTable.tableName,
        NOTIFICATION_TOPIC_ARN: notificationTopic.topicArn,
        SCHEDULE_GROUP_NAME: scheduler.scheduleGroupName,
        SCHEDULER_TARGET_ARN: this.checkQueueDrainedArn,
        SCHEDULER_ROLE_ARN: scheduler.schedulerRoleArn,
        SCHEDULER_DLQ_ARN: queues.validatorDlq.queueArn,
        WORK_QUEUE_URL: queues.workQueue.queueUrl,
        QUIET_PERIOD_SECONDS: String(config.quietPeriodSeconds),
        MAX_RECHECKS: String(config.maxRechecks),
      },
    });
  }

  /** Role + log group for one function; the role may only write to its own log group and use the CMK. */
  private createRole(
    name: string,
    encryptionKey: kms.IKey,
  ): { role: iam.Role; logGroup: logs.LogGroup } {
    const logGroup = new logs.LogGroup(this, `${name}Logs`, { retention: LOG_RETENTION });
    const role = new iam.Role(this, `${name}Role`, {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    });
    logGroup.grantWrite(role);
    encryptionKey.grant(role, "kms:Decrypt", "kms:GenerateDataKey");
    return { role, logGroup };
  }

  private allowTable(role: iam.IRole, table: dynamodb.ITable, operations: readonly string[]): void {
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: operations.map((operation) => `dynamodb:${operation}`),
        resources: [table.tableArn],
      }),
    );
  }

  /** Create schedules only in the batch-close group and pass only the Scheduler role. */
  private allowScheduling(role: iam.IRole, scheduler: SchedulerWiring): void {
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["scheduler:CreateSchedule"],
        resources: [
          Stack.of(this).formatArn({
            service: "scheduler",
            resource: "schedule",
            resourceName: `${scheduler.scheduleGroupName}/*`,
          }),
        ],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["iam:PassRole"],
        resources: [scheduler.schedulerRoleArn],
        conditions: { StringEquals: { "iam:PassedToService": "scheduler.amazonaws.com" } },
      }),
    );
  }

  /**
   * Properties shared by the three functions. All of them use the same staged code asset
   * (sources + generated `index.mjs` shims) and differ only in the handler path.
   */
  private commonProps(
    directory: (typeof LAMBDA_FUNCTION_DIRECTORIES)[number],
    role: iam.IRole,
    logGroup: logs.ILogGroup,
  ): lambda.FunctionProps {
    return {
      code: this.code,
      handler: lambdaHandlerPath(directory),
      runtime: LAMBDA_RUNTIME,
      architecture: lambda.Architecture.ARM_64,
      role,
      logGroup,
    };
  }
}
