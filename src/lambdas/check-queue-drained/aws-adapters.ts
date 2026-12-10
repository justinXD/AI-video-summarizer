/**
 * Adaptadores AWS de los puertos de `CheckQueueDrained`: lectura de la cola (SQS)
 * y publicación del aviso de finalización (SNS).
 */
import { GetQueueAttributesCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { PublishCommand, type SNSClient } from "@aws-sdk/client-sns";

import type { CompletionMessage } from "./completion-report.ts";
import type { CompletionNotifier, QueueDepth, QueueDepthReader } from "./service.ts";

const QUEUE_ATTRIBUTES = [
  "ApproximateNumberOfMessages",
  "ApproximateNumberOfMessagesNotVisible",
  "ApproximateNumberOfMessagesDelayed",
] as const;

/** Lee los tres contadores de mensajes con `GetQueueAttributes`. */
export class SqsQueueDepthReader implements QueueDepthReader {
  private readonly client: Pick<SQSClient, "send">;
  constructor(client: Pick<SQSClient, "send">) {
    this.client = client;
  }

  /** @throws Error si SQS falla o devuelve un contador ausente o no numérico. */
  async getDepth(queueUrl: string): Promise<QueueDepth> {
    const response = await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: [...QUEUE_ATTRIBUTES] }),
    );
    const attributes = response.Attributes ?? {};
    return {
      visible: readCounter(attributes, "ApproximateNumberOfMessages"),
      inFlight: readCounter(attributes, "ApproximateNumberOfMessagesNotVisible"),
      delayed: readCounter(attributes, "ApproximateNumberOfMessagesDelayed"),
    };
  }
}

/** Falla cerrado: un contador ausente impediría cerrar un lote con la cola sin verificar. */
function readCounter(attributes: Record<string, string>, name: string): number {
  const value = Number(attributes[name]);
  if (attributes[name] === undefined || !Number.isInteger(value) || value < 0) {
    throw new Error(`Queue attribute ${name} is missing or invalid`);
  }
  return value;
}

/** Publica el mensaje de finalización en el topic de notificaciones. */
export class SnsCompletionNotifier implements CompletionNotifier {
  private readonly client: Pick<SNSClient, "send">;
  private readonly topicArn: string;
  constructor(client: Pick<SNSClient, "send">, topicArn: string) {
    this.client = client;
    this.topicArn = topicArn;
  }

  /** @throws Error propagado del SDK si `Publish` falla. */
  async publish(message: CompletionMessage): Promise<void> {
    await this.client.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Subject: message.subject,
        Message: message.body,
      }),
    );
  }
}
