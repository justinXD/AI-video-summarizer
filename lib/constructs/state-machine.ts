/** Máquina de estados que procesa cada video. */

import { Duration, Stack } from "aws-cdk-lib";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Construct } from "constructs";
import type { VideoSummarizerConfig } from "../config.ts";
import type { Lambdas } from "./lambdas.ts";
import { LOG_RETENTION } from "./log-retention.ts";
import type { StorageBuckets } from "./storage-buckets.ts";
import type { WorkQueues } from "./work-queues.ts";

/** Seconds between two `GetTranscriptionJob` calls (Requirement 4.3). */
export const TRANSCRIBE_POLL_INTERVAL_SECONDS = 60;
/** Maximum `GetTranscriptionJob` calls before the video is recorded as failed (Requirement 4.3). */
export const TRANSCRIBE_MAX_POLL_ATTEMPTS = 90;
/** Task timeout of `SummarizeTranscript`: the Lambda timeout (900 s) plus 30 s of margin. */
export const SUMMARIZE_TASK_TIMEOUT = Duration.seconds(930);
/** Global execution timeout: up to 90 min of polling plus up to 60 min of batch rechecks. */
export const STATE_MACHINE_TIMEOUT = Duration.hours(3);
/** Maximum length of the `ErrorCause` message attribute sent to `workDlq`. */
export const ERROR_CAUSE_MAX_LENGTH = 1000;

/** Task timeout of the DynamoDB state-tracking calls (`MarkPending`, `MarkBatchActivity`). */
export const STATE_UPDATE_TASK_TIMEOUT = Duration.seconds(30);
/** Attempts (after the first call) for transient DynamoDB errors before taking the failure path. */
export const STATE_UPDATE_MAX_RETRIES = 5;
/**
 * Error name of a failed condition in the `aws-sdk:dynamodb` integration. Prefix `DynamoDb`
 * (mixed case) applies to SDK integrations; the optimized `dynamodb:*` integration uses
 * `DynamoDB`. See https://docs.aws.amazon.com/step-functions/latest/dg/connect-ddb.html
 */
export const DDB_CONDITIONAL_CHECK_FAILED = "DynamoDb.ConditionalCheckFailedException";
/** Transient DynamoDB errors worth retrying with backoff. */
export const DDB_TRANSIENT_ERRORS = [
  "DynamoDb.ProvisionedThroughputExceededException",
  "DynamoDb.RequestLimitExceeded",
  "DynamoDb.ThrottlingException",
  "DynamoDb.InternalServerErrorException",
  "States.Timeout",
];

/** Error names produced by the state machine itself (not by an AWS service). */
export const TRANSCRIPTION_FAILED_ERROR = "TranscriptionFailed";
/** Nombre del error por tiempo de espera de transcripción. */
export const TRANSCRIPTION_TIMEOUT_ERROR = "TranscriptionTimeout";

/** `Error` returned when a task fails without a usable name; matches the `CheckQueueDrained` contract. */
const UNKNOWN_ERROR_NAME = "UnknownError";
/** Same pattern as `ERROR_NAME` in `src/lambdas/check-queue-drained/check-input.ts`. */
const ERROR_NAME_PATTERN = "/^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/";
const TRANSCRIPT_KEY_PREFIX = "transcripts/";

/** Wraps a JSONata expression in the delimiters Step Functions requires. */
const jsonata = (expression: string): string => `{% ${expression} %}`;

/** Variables of the execution (JSONata mode). Initialised by `StartTranscription`. */
const FAILURE_FROM_CATCH = {
  failed: true,
  errorName: jsonata("$states.errorOutput.Error"),
  errorCause: jsonata(
    '$exists($states.errorOutput.Cause) ? $string($states.errorOutput.Cause) : ""',
  ),
};

/** Propiedades de la máquina de estados. */
export interface VideoStateMachineProps {
  readonly config: VideoSummarizerConfig;
  readonly encryptionKey: kms.IKey;
  readonly buckets: StorageBuckets;
  readonly queues: WorkQueues;
  /** `batch-state` table; the role may only `UpdateItem` on it (no indexes, no wildcards). */
  readonly batchStateTable: dynamodb.ITable;
  readonly lambdas: Pick<Lambdas, "summarizeTranscript" | "checkQueueDrained">;
}

/**
 * Standard state machine that processes one video (design, Componente 4).
 *
 * Input (from the Pipe, task 10.6): `{ messageId, video: VideoWorkMessage }`.
 * The definition uses the JSONata query language and execution variables
 * (`video`, `pollAttempts`, `recheckCount`, `failed`, `errorName`, `errorCause`,
 * `recheckAfterSeconds`, `queueUrl`), so no state needs `ResultPath` plumbing.
 *
 * ```
 * MarkPending -> MarkBatchActivity -> StartTranscription -> WaitTranscription -> GetTranscription -> CheckTranscriptionStatus
 *   COMPLETED -> SummarizeTranscript -> CheckQueueDrained
 *   FAILED / attempts exhausted / task error -> RecordFailure -> CheckQueueDrained
 * CheckQueueDrained -> NeedsRecheck -> WaitQuietPeriod -> CheckQueueDrained (<= maxRechecks)
 *                                   -> IsFailed -> Failed | Succeeded
 * ```
 *
 * `MarkPending` and `MarkBatchActivity` (SDK integration with DynamoDB, no Lambda) run first on
 * every execution. They put the video back in `PENDING` (`FAILED` -> `PENDING` when a video is
 * redriven from `workDlq`, `PENDING` -> `PENDING` on the first run) and renew the batch's
 * `lastActivityAt`. The Pipe deletes the SQS message when the execution starts, so without this
 * the queue looks empty, the redriven videos are still `FAILED` (a final state) and the quiet
 * period is already over, and `CheckQueueDrained` closes the batch early. A condition failure
 * (video `SUCCEEDED`/`SKIPPED`/`REJECTED`, or the batch `lastActivityAt` already newer) is
 * caught and the normal flow continues; transient errors are retried and, when exhausted, take
 * `RecordFailure`. A `CLOSED` batch is never reopened: the batch `status` is not touched.
 *
 * Choices that go beyond the design, both to keep batch accounting consistent:
 * `RecordFailure` retries and, if it still fails, continues to `CheckQueueDrained`;
 * a failing `CheckQueueDrained` (after retries) does not change the video outcome.
 *
 * Security: the execution role only gets Transcribe `StartTranscriptionJob`/`GetTranscriptionJob`
 * on `sum-*` jobs, read on `source`, write on `transcripts/*`, the CMK, invoke of the two
 * Lambdas and `sqs:SendMessage` on `workDlq`. Logs: level `ERROR`, no execution data.
 */
export class VideoStateMachine extends Construct {
  public readonly stateMachine: sfn.StateMachine;
  public readonly logGroup: logs.LogGroup;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Dependencias de la máquina.
   */
  constructor(scope: Construct, id: string, props: VideoStateMachineProps) {
    super(scope, id);
    const { config, buckets, queues, lambdas } = props;

    this.logGroup = new logs.LogGroup(this, "Logs", { retention: LOG_RETENTION });

    const markPending = this.buildMarkPending(props);
    const markBatchActivity = this.buildMarkBatchActivity(props);
    const startTranscription = this.buildStartTranscription(props);
    const waitTranscription = new sfn.Wait(this, "WaitTranscription", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      time: sfn.WaitTime.duration(Duration.seconds(TRANSCRIBE_POLL_INTERVAL_SECONDS)),
    });
    const getTranscription = this.buildGetTranscription();
    const checkTranscriptionStatus = new sfn.Choice(this, "CheckTranscriptionStatus", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
    });
    const summarizeTranscript = this.buildSummarizeTranscript(lambdas);
    const recordFailure = this.buildRecordFailure(queues);
    const checkQueueDrained = this.buildCheckQueueDrained(lambdas);
    const needsRecheck = new sfn.Choice(this, "NeedsRecheck", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
    });
    const waitQuietPeriod = new sfn.Wait(this, "WaitQuietPeriod", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      time: sfn.WaitTime.seconds(jsonata("$recheckAfterSeconds")),
      assign: { recheckCount: jsonata("$recheckCount + 1") },
    });
    const isFailed = new sfn.Choice(this, "IsFailed", { queryLanguage: sfn.QueryLanguage.JSONATA });
    const failed = new sfn.Fail(this, "Failed", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      error: jsonata("$errorName"),
      cause: jsonata(`$substring($errorCause, 0, ${ERROR_CAUSE_MAX_LENGTH})`),
    });
    const succeeded = new sfn.Succeed(this, "Succeeded", {
      queryLanguage: sfn.QueryLanguage.JSONATA,
    });

    // Condition failures mean "nothing to change": continue with the unchanged input. Any other
    // error (after the retries) records the failure so no video runs without a coherent record.
    for (const [task, next] of [
      [markPending, markBatchActivity],
      [markBatchActivity, startTranscription],
    ] as const) {
      task.addCatch(next, {
        errors: [DDB_CONDITIONAL_CHECK_FAILED],
        outputs: jsonata("$states.input"),
      });
      task.addCatch(recordFailure, {
        errors: [sfn.Errors.ALL],
        assign: { ...this.initialVariables(props), ...FAILURE_FROM_CATCH },
      });
      task.next(next);
    }

    // Start: ConflictException means the job already exists (retry or duplicate): keep polling.
    startTranscription.addCatch(waitTranscription, {
      errors: ["Transcribe.ConflictException"],
      assign: this.initialVariables(props),
    });
    startTranscription.addCatch(recordFailure, {
      errors: [sfn.Errors.ALL],
      assign: { ...this.initialVariables(props), ...FAILURE_FROM_CATCH },
    });
    startTranscription.next(waitTranscription);

    waitTranscription.next(getTranscription);
    getTranscription.addRetry({
      errors: [sfn.Errors.TASKS_FAILED],
      interval: Duration.seconds(10),
      maxAttempts: 3,
      backoffRate: 2,
    });
    getTranscription.addCatch(recordFailure, {
      errors: [sfn.Errors.ALL],
      assign: FAILURE_FROM_CATCH,
    });
    getTranscription.next(checkTranscriptionStatus);

    checkTranscriptionStatus
      .when(
        sfn.Condition.jsonata(jsonata("$transcriptionStatus = 'COMPLETED'")),
        summarizeTranscript,
      )
      .when(sfn.Condition.jsonata(jsonata("$transcriptionStatus = 'FAILED'")), recordFailure, {
        assign: {
          failed: true,
          errorName: TRANSCRIPTION_FAILED_ERROR,
          errorCause: jsonata("$transcriptionFailureReason"),
        },
      })
      .when(
        sfn.Condition.jsonata(jsonata(`$pollAttempts >= ${TRANSCRIBE_MAX_POLL_ATTEMPTS}`)),
        recordFailure,
        {
          assign: {
            failed: true,
            errorName: TRANSCRIPTION_TIMEOUT_ERROR,
            errorCause: `Transcription still running after ${TRANSCRIBE_MAX_POLL_ATTEMPTS} polling attempts`,
          },
        },
      )
      .otherwise(waitTranscription);

    summarizeTranscript.addCatch(recordFailure, {
      errors: [sfn.Errors.ALL],
      assign: FAILURE_FROM_CATCH,
    });
    summarizeTranscript.next(checkQueueDrained);

    recordFailure.addRetry({
      errors: [sfn.Errors.TASKS_FAILED],
      interval: Duration.seconds(5),
      maxAttempts: 3,
      backoffRate: 2,
    });
    // The failure is still counted in the batch even if the DLQ write is lost.
    recordFailure.addCatch(checkQueueDrained, { errors: [sfn.Errors.ALL] });
    recordFailure.next(checkQueueDrained);

    checkQueueDrained.addCatch(isFailed, {
      errors: [sfn.Errors.ALL],
      assign: { recheckAfterSeconds: 0 },
    });
    checkQueueDrained.next(needsRecheck);

    needsRecheck
      .when(
        sfn.Condition.jsonata(
          jsonata(`$recheckAfterSeconds > 0 and $recheckCount < ${config.maxRechecks}`),
        ),
        waitQuietPeriod,
      )
      .otherwise(isFailed);
    waitQuietPeriod.next(checkQueueDrained);

    isFailed.when(sfn.Condition.jsonata(jsonata("$failed")), failed).otherwise(succeeded);

    this.stateMachine = new sfn.StateMachine(this, "StateMachine", {
      stateMachineType: sfn.StateMachineType.STANDARD,
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(markPending),
      timeout: STATE_MACHINE_TIMEOUT,
      logs: {
        destination: this.logGroup,
        level: sfn.LogLevel.ERROR,
        includeExecutionData: false,
      },
    });
    this.grantStorageAccess(buckets, props.encryptionKey);
  }

  /** Variables every path needs; set by `StartTranscription` and, on its catches, by the catch. */
  private initialVariables(props: VideoStateMachineProps): Record<string, unknown> {
    return {
      video: jsonata("$states.input.video"),
      queueUrl: props.queues.workQueue.queueUrl,
      pollAttempts: 0,
      recheckCount: 0,
      failed: false,
      errorName: "",
      errorCause: "",
    };
  }

  /**
   * `MarkPending`: video item `FAILED`/`PENDING` -> `PENDING` (and `REMOVE errorName`).
   * Any other status fails the condition and is left untouched.
   */
  private buildMarkPending(props: VideoStateMachineProps): tasks.CallAwsService {
    const task = tasks.CallAwsService.jsonata(this, "MarkPending", {
      service: "dynamodb",
      action: "updateItem",
      iamAction: "dynamodb:UpdateItem",
      iamResources: [props.batchStateTable.tableArn],
      taskTimeout: sfn.Timeout.duration(STATE_UPDATE_TASK_TIMEOUT),
      parameters: {
        TableName: props.batchStateTable.tableName,
        Key: {
          pk: { S: jsonata('"BATCH#" & $states.input.video.batchId') },
          sk: { S: jsonata('"VIDEO#" & $states.input.video.jobName') },
        },
        UpdateExpression: "SET #status = :pending, updatedAt = :now REMOVE errorName",
        ConditionExpression: "#status IN (:pending, :failed)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":pending": { S: "PENDING" },
          ":failed": { S: "FAILED" },
          ":now": { S: jsonata("$now()") },
        },
      },
      outputs: jsonata("$states.input"),
    });
    this.addTransientRetry(task);
    return task;
  }

  /**
   * `MarkBatchActivity`: advances `lastActivityAt` of the batch META item, never backwards
   * (same rule as `touchActivity`). The batch `status` is not touched, so `CLOSED` stays closed.
   */
  private buildMarkBatchActivity(props: VideoStateMachineProps): tasks.CallAwsService {
    const task = tasks.CallAwsService.jsonata(this, "MarkBatchActivity", {
      service: "dynamodb",
      action: "updateItem",
      iamAction: "dynamodb:UpdateItem",
      iamResources: [props.batchStateTable.tableArn],
      taskTimeout: sfn.Timeout.duration(STATE_UPDATE_TASK_TIMEOUT),
      parameters: {
        TableName: props.batchStateTable.tableName,
        Key: {
          pk: { S: jsonata('"BATCH#" & $states.input.video.batchId') },
          sk: { S: "META" },
        },
        UpdateExpression: "SET lastActivityAt = :now",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(lastActivityAt) OR lastActivityAt < :now)",
        ExpressionAttributeValues: { ":now": { S: jsonata("$now()") } },
      },
      outputs: jsonata("$states.input"),
    });
    this.addTransientRetry(task);
    return task;
  }

  private addTransientRetry(task: tasks.CallAwsService): void {
    task.addRetry({
      errors: DDB_TRANSIENT_ERRORS,
      interval: Duration.seconds(2),
      maxAttempts: STATE_UPDATE_MAX_RETRIES,
      backoffRate: 2,
      maxDelay: Duration.seconds(30),
      jitterStrategy: sfn.JitterType.FULL,
    });
  }

  private buildStartTranscription(props: VideoStateMachineProps): tasks.CallAwsService {
    const { config, buckets } = props;
    return tasks.CallAwsService.jsonata(this, "StartTranscription", {
      service: "transcribe",
      action: "startTranscriptionJob",
      iamAction: "transcribe:StartTranscriptionJob",
      iamResources: [this.transcriptionJobArn()],
      // No `Settings`: no speaker labels and no language identification (Requirement 4.1).
      parameters: {
        TranscriptionJobName: jsonata("$states.input.video.jobName"),
        LanguageCode: config.transcribe.languageCode,
        Media: {
          MediaFileUri: jsonata(`"s3://${buckets.source.bucketName}/" & $states.input.video.key`),
        },
        OutputBucketName: buckets.transcripts.bucketName,
        OutputKey: jsonata(`"${TRANSCRIPT_KEY_PREFIX}" & $states.input.video.jobName & ".json"`),
      },
      assign: this.initialVariables(props),
    });
  }

  private buildGetTranscription(): tasks.CallAwsService {
    return tasks.CallAwsService.jsonata(this, "GetTranscription", {
      service: "transcribe",
      action: "getTranscriptionJob",
      iamAction: "transcribe:GetTranscriptionJob",
      iamResources: [this.transcriptionJobArn()],
      parameters: { TranscriptionJobName: jsonata("$video.jobName") },
      assign: {
        pollAttempts: jsonata("$pollAttempts + 1"),
        transcriptionStatus: jsonata("$states.result.TranscriptionJob.TranscriptionJobStatus"),
        transcriptionFailureReason: jsonata(
          '$exists($states.result.TranscriptionJob.FailureReason) ? $states.result.TranscriptionJob.FailureReason : ""',
        ),
      },
    });
  }

  private buildSummarizeTranscript(lambdas: VideoStateMachineProps["lambdas"]): tasks.LambdaInvoke {
    const task = tasks.LambdaInvoke.jsonata(this, "SummarizeTranscript", {
      lambdaFunction: lambdas.summarizeTranscript,
      payloadResponseOnly: true,
      // Disable CDK's default 2 s retrier: the design defines its own backoff below.
      retryOnServiceExceptions: false,
      taskTimeout: sfn.Timeout.duration(SUMMARIZE_TASK_TIMEOUT),
      payload: sfn.TaskInput.fromObject({
        video: jsonata("$video"),
        transcriptKey: jsonata(`"${TRANSCRIPT_KEY_PREFIX}" & $video.jobName & ".json"`),
      }),
    });
    const lambdaBackoff = {
      interval: Duration.seconds(30),
      backoffRate: 1.5,
      maxDelay: Duration.seconds(300),
    };
    task.addRetry({
      ...lambdaBackoff,
      errors: ["Lambda.ServiceException", "Lambda.AWSLambdaException", "Lambda.SdkClientException"],
      maxAttempts: 6,
    });
    task.addRetry({
      ...lambdaBackoff,
      errors: ["Lambda.TooManyRequestsException"],
      maxAttempts: 20,
    });
    // Bedrock throttling that outlived the SDK retries inside the Lambda.
    task.addRetry({ ...lambdaBackoff, errors: ["ThrottledError"], maxAttempts: 5 });
    return task;
  }

  private buildRecordFailure(queues: WorkQueues): tasks.CallAwsService {
    const stringAttribute = (value: string) => ({
      DataType: "String",
      StringValue: jsonata(value),
    });
    return tasks.CallAwsService.jsonata(this, "RecordFailure", {
      service: "sqs",
      action: "sendMessage",
      iamAction: "sqs:SendMessage",
      iamResources: [queues.workDlq.queueArn],
      parameters: {
        QueueUrl: queues.workDlq.queueUrl,
        // Same body as the original message, so the DLQ redrive can resend it as is.
        MessageBody: jsonata("$string($video)"),
        MessageAttributes: {
          ErrorName: stringAttribute(`$errorName != "" ? $errorName : "${UNKNOWN_ERROR_NAME}"`),
          ErrorCause: stringAttribute(
            `$substring($errorCause != "" ? $errorCause : "No cause reported", 0, ${ERROR_CAUSE_MAX_LENGTH})`,
          ),
          ExecutionId: stringAttribute("$states.context.Execution.Id"),
        },
      },
    });
  }

  private buildCheckQueueDrained(lambdas: VideoStateMachineProps["lambdas"]): tasks.LambdaInvoke {
    // `errorName` must be omitted on success and match the Lambda's pattern on failure, so the
    // whole payload is one JSONata expression (an `undefined` field would raise an error).
    const common =
      '"mode": "VIDEO_RESULT", "batchId": $video.batchId, "jobName": $video.jobName, ' +
      '"queueUrl": $queueUrl, "recheckCount": $recheckCount';
    const validErrorName = `$exists($match($errorName, ${ERROR_NAME_PATTERN})) ? $errorName : "${UNKNOWN_ERROR_NAME}"`;
    // Object keys inside JSONata must be quoted strings; bare identifiers are parsed as paths.
    const payload = jsonata(
      `$failed ? {${common}, "outcome": "FAILED", "errorName": ${validErrorName}} : ` +
        `{${common}, "outcome": "SUCCEEDED"}`,
    );
    const task = tasks.LambdaInvoke.jsonata(this, "CheckQueueDrained", {
      lambdaFunction: lambdas.checkQueueDrained,
      payloadResponseOnly: true,
      retryOnServiceExceptions: false,
      payload: sfn.TaskInput.fromText(payload),
      assign: { recheckAfterSeconds: jsonata("$states.result.recheckAfterSeconds") },
    });
    // Covers Publish failures (the Lambda reopens the batch) and transient Lambda errors.
    task.addRetry({
      errors: [sfn.Errors.ALL],
      interval: Duration.seconds(10),
      maxAttempts: 3,
      backoffRate: 2,
    });
    return task;
  }

  private transcriptionJobArn(): string {
    // Jobs are always named `sum-<hash>` (src/shared/naming.ts).
    return Stack.of(this).formatArn({
      service: "transcribe",
      resource: "transcription-job",
      resourceName: "sum-*",
    });
  }

  /** Transcribe reads the video and writes the transcript with the execution role's identity. */
  private grantStorageAccess(buckets: StorageBuckets, encryptionKey: kms.IKey): void {
    const role = this.stateMachine.role;
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [buckets.source.arnForObjects("*")],
      }),
    );
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [buckets.transcripts.arnForObjects(`${TRANSCRIPT_KEY_PREFIX}*`)],
      }),
    );
    // Decrypt: read the source and use the CMK-encrypted queue. GenerateDataKey: write the
    // transcript and send to the CMK-encrypted `workDlq`.
    encryptionKey.grant(role, "kms:Decrypt", "kms:GenerateDataKey");
  }
}
