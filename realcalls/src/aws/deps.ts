// Real AWS clients for the Lambda handlers, built once per warm container from
// the environment the CDK stack sets (infra/stack.ts). Tests never load this.
import { ComprehendClient } from "@aws-sdk/client-comprehend";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SSMClient } from "@aws-sdk/client-ssm";
import { TranscribeClient } from "@aws-sdk/client-transcribe";
import { bedrockModelClient } from "../grade/model";
import { comprehendDetector } from "./comprehend";
import { kmsSealer } from "./envelope";
import { makeInbox, presignRecordingPut } from "./inbox";
import { makeTranscriber } from "./transcribe";
import { makeQueue } from "./queue";
import { DynamoStore } from "./store";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
};

let built: ReturnType<typeof build> | null = null;

function build() {
  const s3 = new S3Client({});
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const kms = new KMSClient({});
  const store = new DynamoStore(
    doc,
    { calls: need("CALLS_TABLE"), keys: need("KEYS_TABLE"), audit: need("AUDIT_TABLE") },
    kmsSealer(kms, need("MASK_KEY_KMS_ID")),
    process.env.CREDS_KMS_ID ? kmsSealer(kms, process.env.CREDS_KMS_ID) : undefined,
  );
  return {
    store,
    s3,
    inbox: makeInbox(s3, need("INBOX_BUCKET")),
    presign: (key: string, contentType: string) => presignRecordingPut(s3, need("INBOX_BUCKET"), key, contentType),
    transcriber: makeTranscriber(new TranscribeClient({}), { bucket: need("INBOX_BUCKET"), kmsKeyId: process.env.DATA_KMS_ID }),
    queue: makeQueue(new SQSClient({}), need("QUEUE_URL")),
    detector: comprehendDetector(new ComprehendClient({})),
    model: bedrockModelClient(),
    secrets: new SecretsManagerClient({}),
    ssm: new SSMClient({}),
    env: {
      inboxBucket: need("INBOX_BUCKET"),
      passKeyParam: need("PASS_KEY_PARAM"),
      syncSecretArn: need("SYNC_SECRET_ARN"),
      numbersSecretArn: need("NUMBERS_SECRET_ARN"),
      setmoNumbersUrl: need("SETMO_NUMBERS_URL"),
    },
  };
}

export function awsDeps() {
  built ??= build();
  return built;
}
export type AwsDeps = ReturnType<typeof build>;
