/**
 * Fábrica de clientes del SDK de AWS v3 fijada a `us-east-1` (Requirement 19.2).
 *
 * La región es una constante: ignora `AWS_REGION` y `AWS_DEFAULT_REGION` para que
 * ningún entorno pueda desplazar los datos persistentes a otra región. La
 * inferencia de Bedrock sigue invocándose desde `us-east-1`; el perfil `us.`
 * decide el enrutamiento dentro de EE. UU. Cada cliente se crea una sola vez por
 * entorno de ejecución para reutilizar conexiones entre invocaciones.
 */
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { SNSClient } from "@aws-sdk/client-sns";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

/** Región de operación de todos los clientes. */
export const AWS_REGION = "us-east-1";

const clientConfig = { region: AWS_REGION } as const;

/** Memoiza una fábrica: la primera llamada crea el cliente y las demás lo reutilizan. */
function once<T>(create: () => T): () => T {
  let instance: T | undefined;
  return () => (instance ??= create());
}

/** @returns Cliente de S3 compartido (se crea una sola vez por entorno de ejecución). */
export const getS3Client = once(() => new S3Client(clientConfig));
/** @returns Cliente de SQS compartido. */
export const getSqsClient = once(() => new SQSClient(clientConfig));
/** @returns Cliente de SNS compartido. */
export const getSnsClient = once(() => new SNSClient(clientConfig));
/** @returns Cliente de EventBridge Scheduler compartido. */
export const getSchedulerClient = once(() => new SchedulerClient(clientConfig));
/** @returns Cliente de Bedrock Runtime compartido. */
export const getBedrockRuntimeClient = once(() => new BedrockRuntimeClient(clientConfig));
/** @returns Cliente de documentos de DynamoDB compartido. */
export const getDynamoDocumentClient = once(() =>
  DynamoDBDocumentClient.from(new DynamoDBClient(clientConfig), {
    marshallOptions: { removeUndefinedValues: true },
  }),
);
