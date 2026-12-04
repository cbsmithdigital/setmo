// cdk-nag findings that are deliberate across the whole stack, each with its
// reason. Findings that only concern one resource are acknowledged next to it
// in infra/stack.ts. Anything not acknowledged fails the synth.
import { Validations, type Stack } from "aws-cdk-lib";

export function acknowledgeFindings(stack: Stack) {
  Validations.of(stack).acknowledge(
    {
      // Granular rules are acknowledged by their base id without the pack prefix
      // (cdk-nag v3), which covers every finding of that rule.
      id: "AwsSolutions-IAM5",
      reason:
        "The wildcards come from CDK grant helpers (action families such as kms:GenerateDataKey* and s3:GetObject*, and the Calls table's index/* for its two indexes), all on this stack's own resources; from X-Ray tracing (xray:Put* needs resource *); and from Comprehend DetectPiiEntities, which has no resource-level permissions.",
    },
    {
      id: "AwsSolutions-IAM4",
      reason: "AWSLambdaBasicExecutionRole (function logs) and AmazonAPIGatewayPushToCloudWatchLogs (API logs) are AWS's minimal managed policies for logging.",
    },
    {
      id: "AwsSolutions::AwsSolutions-L1",
      reason: "Node.js 24 (LTS) on purpose: it's the version the box is built and tested on. Move to the next LTS runtime once the build machine and tests move with it.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-IAMNoInlinePolicy",
      reason: "CDK writes each function's least-privilege grants as an inline policy on that function's own role; no role is shared.",
    },
    {
      id: "AwsSolutions::AwsSolutions-COG4",
      reason:
        "Callers aren't Cognito users, so each function authenticates its caller itself: browsers with SetMo's short-lived ES256 viewer pass (requires two-step sign-in), SetMo's sync with an HMAC signature, integrators with hashed per-customer API keys, CallRail and GHL with per-customer webhook secrets.",
    },
    {
      id: "AwsSolutions::AwsSolutions-APIG4",
      reason: "Same as AwsSolutions-COG4: authentication happens in each function (viewer pass, HMAC, hashed API keys, webhook secrets). A Lambda authorizer may front these later.",
    },
    {
      id: "AwsSolutions::AwsSolutions-APIG2",
      reason: "Bodies differ by source (CallRail, GHL, the Calls API) and are validated with zod in each function; path parameters are validated by the API.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-APIGWSSLEnabled",
      reason: "Backend client certificates apply to HTTP integrations; this API only invokes Lambda functions.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-APIGWCacheEnabledAndEncrypted",
      reason: "Caching is off on purpose: responses can carry patient data and are sent no-store.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-LambdaInsideVPC",
      reason:
        "The functions reach only AWS service endpoints (DynamoDB, S3, KMS, SQS, Secrets Manager, SSM, Comprehend, Transcribe, Bedrock) over TLS with SigV4-signed requests, plus SetMo over HTTPS. There are no private network resources to protect; a VPC with the interface endpoints these services need would add roughly $100 a month fixed without reducing data exposure in this design. Revisit if a customer requires it.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-LambdaConcurrency",
      reason:
        "New AWS accounts can start with a 10-execution concurrency limit, so reserving concurrency could block deployment. The processor's parallelism is capped by its SQS event source (maxConcurrency 5) instead. Reserve concurrency once the account's limits are raised.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-DynamoDBPITREnabled",
      reason: "Point-in-time recovery would keep deleted transcripts and keys for 35 days, past the promised keep window. AWS Backup takes daily backups kept 7 days instead.",
    },
    {
      id: "AwsSolutions::AwsSolutions-DDB3",
      reason: "Same as HIPAA.Security-DynamoDBPITREnabled: AWS Backup (7 days) replaces point-in-time recovery, which would keep deleted transcripts for 35 days.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-S3BucketReplicationEnabled",
      reason: "Inbox objects are transient (deleted after processing, expired after a day) and must not be copied elsewhere; access and trail logs stay in one region, and CloudTrail itself records every region.",
    },
    {
      id: "HIPAA.Security::HIPAA.Security-SecretsManagerRotationEnabled",
      reason: "These HMAC secrets are shared with SetMo, so rotating them needs both sides; it's a manual yearly procedure (docs/STATUS.md) rather than automatic rotation.",
    },
    {
      id: "AwsSolutions::AwsSolutions-SMG4",
      reason: "Same as HIPAA.Security-SecretsManagerRotationEnabled: shared HMAC secrets rotated manually with SetMo, yearly.",
    },
  );
}
