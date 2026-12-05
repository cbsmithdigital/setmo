// The box's AWS resources. Everything that touches a real call lives here, in
// its own account under Amazon's BAA. Design: docs/ARCHITECTURE.md.
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, Validations, type StackProps } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as backup from "aws-cdk-lib/aws-backup";
import * as cloudtrail from "aws-cdk-lib/aws-cloudtrail";
import * as cw from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as ddb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as guardduty from "aws-cdk-lib/aws-guardduty";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secrets from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import type { Construct } from "constructs";

const here = path.dirname(fileURLToPath(import.meta.url));
const handlerPath = (name: string) => path.join(here, "..", "src", "handlers", `${name}.ts`);

/** Bedrock models the box may call: US inference profiles and the models they route to. */
const MODELS = { grade: "anthropic.claude-sonnet-4-6", triage: "anthropic.claude-haiku-4-5-20251001-v1:0" };
const US_REGIONS = ["us-east-1", "us-east-2", "us-west-2"];

export type RealCallsProps = StackProps & {
  /** SetMo's web origin: the only site allowed to upload recordings from a browser. */
  setmoOrigin: string;
  /** SetMo's endpoint for staff-level numbers. */
  setmoNumbersUrl: string;
  /** Who gets alarms (dead-letter queue, errors). */
  alertEmail?: string;
};

export class RealCallsStack extends Stack {
  constructor(scope: Construct, id: string, props: RealCallsProps) {
    super(scope, id, props);

    // ---- encryption keys ----
    const dataKey = new kms.Key(this, "DataKey", {
      alias: "realcalls/data",
      description: "Real-call box: tables, buckets, queue, logs, secrets",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    dataKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "CloudWatchLogs",
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"],
        resources: ["*"],
        conditions: { ArnLike: { "kms:EncryptionContext:aws:logs:arn": `arn:aws:logs:${this.region}:${this.account}:*` } },
      }),
    );
    // The audit trail encrypts its log files with this key. CDK's Trail adds the
    // bucket policy but not this (the first deploy failed without it). Only this
    // account's trail, by name. No encryption-context condition, so files S3
    // encrypts by bucket default on CloudTrail's behalf (aws:s3:arn context) work too.
    const trailName = "realcalls-trail";
    dataKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "CloudTrail",
        principals: [new iam.ServicePrincipal("cloudtrail.amazonaws.com")],
        actions: ["kms:GenerateDataKey*", "kms:DescribeKey"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "aws:SourceArn": `arn:aws:cloudtrail:${this.region}:${this.account}:trail/${trailName}`,
            "aws:SourceAccount": this.account,
          },
        },
      }),
    );
    // Mask keys (label → real value) get their own key: reading a transcript
    // and reading what's behind its labels are separate permissions.
    const maskKeyKey = new kms.Key(this, "MaskKeyKey", {
      alias: "realcalls/mask-keys",
      description: "Real-call box: envelope key for mask keys",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Phone-system API keys a practice gives the box (CallRail), apart from mask
    // keys: only the sync function seals them and only the CallRail check opens them.
    const credsKey = new kms.Key(this, "SourceCredsKey", {
      alias: "realcalls/source-credentials",
      description: "Real-call box: envelope key for phone-system API keys",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---- storage ----
    // Server access logs for the buckets (log delivery needs S3-managed encryption).
    const accessLogs = new s3.Bucket(this, "AccessLogs", {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
      lifecycleRules: [{ expiration: Duration.days(365) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    Validations.of(accessLogs).acknowledge(
      { id: "HIPAA.Security::HIPAA.Security-S3DefaultEncryptionKMS", reason: "S3 server access log delivery doesn't support SSE-KMS target buckets; these logs hold no patient data (requests, not contents)." },
      { id: "HIPAA.Security::HIPAA.Security-S3BucketVersioningEnabled", reason: "Server access logs only, no patient data; kept one year by lifecycle." },
    );

    // Raw calls waiting to be processed and recordings waiting for Transcribe.
    // Unversioned and expired after a day, so deleted means deleted.
    const inbox = new s3.Bucket(this, "Inbox", {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: dataKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: false,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(1) }, { abortIncompleteMultipartUploadAfter: Duration.days(1) }],
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: "inbox/",
      eventBridgeEnabled: true, // a finished upload starts its Transcribe job
      cors: [{ allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: [props.setmoOrigin], allowedHeaders: ["content-type"], maxAge: 300 }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    Validations.of(inbox).acknowledge({ id: "HIPAA.Security::HIPAA.Security-S3BucketVersioningEnabled", reason: "Unversioned on purpose: a processed or expired call must really be gone, not kept as an old version." });

    const tableBase = {
      partitionKey: { name: "pk", type: ddb.AttributeType.STRING },
      sortKey: { name: "sk", type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      encryption: ddb.TableEncryption.CUSTOMER_MANAGED,
      timeToLiveAttribute: "expiresAtEpoch",
      deletionProtection: true,
      // Point-in-time recovery stays off: it would keep deleted transcripts for
      // 35 days. AWS Backup keeps 7 days instead (below).
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      removalPolicy: RemovalPolicy.RETAIN,
    };
    const calls = new ddb.Table(this, "Calls", { ...tableBase, encryptionKey: dataKey });
    calls.addGlobalSecondaryIndex({ indexName: "byOffice", partitionKey: { name: "gsi1pk", type: ddb.AttributeType.STRING }, sortKey: { name: "gsi1sk", type: ddb.AttributeType.STRING } });
    calls.addGlobalSecondaryIndex({ indexName: "byStaff", partitionKey: { name: "gsi2pk", type: ddb.AttributeType.STRING }, sortKey: { name: "gsi2sk", type: ddb.AttributeType.STRING } });
    const keys = new ddb.Table(this, "MaskKeys", { ...tableBase, encryptionKey: maskKeyKey });
    const audit = new ddb.Table(this, "Audit", { ...tableBase, encryptionKey: dataKey });

    // ---- queue ----
    const dlq = new sqs.Queue(this, "ProcessDlq", { encryption: sqs.QueueEncryption.KMS, encryptionMasterKey: dataKey, enforceSSL: true, retentionPeriod: Duration.days(14) });
    const queue = new sqs.Queue(this, "ProcessQueue", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 4 },
    });

    // ---- secrets and settings ----
    const syncSecret = new secrets.Secret(this, "SyncHmacSecret", {
      description: "HMAC secret SetMo signs settings and roster syncs with",
      encryptionKey: dataKey,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    const numbersSecret = new secrets.Secret(this, "NumbersHmacSecret", {
      description: "HMAC secret the box signs staff-level numbers to SetMo with",
      encryptionKey: dataKey,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    // SetMo's public key for viewer passes (not secret). Set after the first deploy.
    const passKey = new ssm.StringParameter(this, "PassPublicKey", {
      parameterName: "/realcalls/setmo-pass-public-key",
      stringValue: "set-after-first-deploy",
      description: "SetMo's ES256 public key (PEM) for viewer passes",
    });

    // ---- functions ----
    const env = {
      CALLS_TABLE: calls.tableName,
      KEYS_TABLE: keys.tableName,
      AUDIT_TABLE: audit.tableName,
      INBOX_BUCKET: inbox.bucketName,
      QUEUE_URL: queue.queueUrl,
      MASK_KEY_KMS_ID: maskKeyKey.keyArn,
      CREDS_KMS_ID: credsKey.keyArn,
      DATA_KMS_ID: dataKey.keyArn,
      PASS_KEY_PARAM: passKey.parameterName,
      SYNC_SECRET_ARN: syncSecret.secretArn,
      NUMBERS_SECRET_ARN: numbersSecret.secretArn,
      SETMO_NUMBERS_URL: props.setmoNumbersUrl,
      SETMO_ORIGIN: props.setmoOrigin,
      NODE_OPTIONS: "--enable-source-maps",
    };
    // `invoked`: how the function is called. Event- and schedule-invoked
    // functions send failed events to the dead-letter queue; API functions
    // answer their caller, and the processor's queue has its own DLQ.
    const fn = (name: string, invoked: "api" | "queue" | "async", opts: { timeout?: Duration; memorySize?: number } = {}) => {
      const logGroup = new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.THREE_MONTHS, encryptionKey: dataKey, removalPolicy: RemovalPolicy.RETAIN });
      const f = new nodejs.NodejsFunction(this, name, {
        entry: handlerPath(name),
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: opts.memorySize ?? 512,
        timeout: opts.timeout ?? Duration.seconds(30),
        environment: env,
        logGroup,
        tracing: lambda.Tracing.ACTIVE,
        bundling: { minify: true, sourceMap: true, target: "node24" },
        ...(invoked === "async" ? { deadLetterQueue: dlq } : {}),
      });
      if (invoked === "async") dlq.grantSendMessages(f);
      else
        Validations.of(f).acknowledge({
          id: "HIPAA.Security::HIPAA.Security-LambdaDLQ",
          reason: invoked === "api" ? "Invoked synchronously by API Gateway: a failure returns to the caller, who retries." : "Invoked by an SQS event source; the queue sends failed calls to its dead-letter queue after 4 tries.",
        });
      return f;
    };
    const intake = fn("intake", "api");
    const processor = fn("processor", "queue", { timeout: Duration.minutes(5), memorySize: 1024 });
    const transcribe = fn("transcribe", "async", { timeout: Duration.minutes(1) });
    const viewer = fn("viewer", "api");
    const sync = fn("sync", "api");
    const notifier = fn("notifier", "async", { timeout: Duration.minutes(2) });
    const sweeper = fn("sweeper", "async", { timeout: Duration.minutes(5) });
    const callrail = fn("callrail", "async", { timeout: Duration.minutes(10), memorySize: 1024 });
    const transcribeJobs = `arn:aws:transcribe:${this.region}:${this.account}:transcription-job/*`;

    // least privilege, function by function
    calls.grantReadWriteData(intake);
    inbox.grantPut(intake); // the call's details, and presigned recording uploads
    queue.grantSendMessages(intake);

    // At most 5 calls at once: protects Bedrock and Comprehend quotas without
    // reserving concurrency (new accounts may start with a limit of 10).
    processor.addEventSource(new SqsEventSource(queue, { batchSize: 1, reportBatchItemFailures: true, maxConcurrency: 5 }));
    calls.grantReadWriteData(processor);
    keys.grantWriteData(processor);
    maskKeyKey.grant(processor, "kms:GenerateDataKey");
    inbox.grantRead(processor);
    inbox.grantDelete(processor);
    processor.addToRolePolicy(new iam.PolicyStatement({ actions: ["comprehend:DetectPiiEntities"], resources: ["*"] }));
    processor.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          ...Object.values(MODELS).map((m) => `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.${m}`),
          ...Object.values(MODELS).flatMap((m) => US_REGIONS.map((r) => `arn:aws:bedrock:${r}::foundation-model/${m}`)),
        ],
      }),
    );

    // Transcribe reads the recording and writes its output with this function's
    // permissions (forward access sessions), so the bucket and key grants here
    // cover the job too.
    calls.grantWriteData(transcribe);
    inbox.grantReadWrite(transcribe);
    inbox.grantDelete(transcribe);
    queue.grantSendMessages(transcribe);
    transcribe.addToRolePolicy(new iam.PolicyStatement({ actions: ["transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob"], resources: [transcribeJobs] }));

    calls.grantReadWriteData(viewer);
    keys.grantReadData(viewer);
    maskKeyKey.grantDecrypt(viewer);
    audit.grantWriteData(viewer);
    passKey.grantRead(viewer);

    calls.grantReadWriteData(sync);
    syncSecret.grantRead(sync);
    credsKey.grant(sync, "kms:GenerateDataKey", "kms:Decrypt"); // seals a CallRail key on connect; opens it to list companies

    // The hourly CallRail check: reads the account's calls with the sealed key,
    // writes recordings and their details into the inbox (Transcribe takes over).
    calls.grantReadWriteData(callrail);
    credsKey.grantDecrypt(callrail);
    inbox.grantPut(callrail);

    calls.grantReadWriteData(notifier);
    numbersSecret.grantRead(notifier);

    calls.grantReadWriteData(sweeper);
    keys.grantReadWriteData(sweeper);
    inbox.grantRead(sweeper);
    inbox.grantDelete(sweeper);

    // ---- API ----
    const apiLogs = new logs.LogGroup(this, "ApiAccessLogs", { retention: logs.RetentionDays.ONE_YEAR, encryptionKey: dataKey, removalPolicy: RemovalPolicy.RETAIN });
    const api = new apigw.RestApi(this, "Api", {
      restApiName: "realcalls",
      endpointTypes: [apigw.EndpointType.REGIONAL],
      cloudWatchRole: true,
      deployOptions: {
        stageName: "prod",
        tracingEnabled: true,
        throttlingRateLimit: 50,
        throttlingBurstLimit: 100,
        loggingLevel: apigw.MethodLoggingLevel.ERROR,
        dataTraceEnabled: false, // never log request or response bodies
        accessLogDestination: new apigw.LogGroupLogDestination(apiLogs),
        accessLogFormat: apigw.AccessLogFormat.custom(
          JSON.stringify({ requestId: "$context.requestId", ip: "$context.identity.sourceIp", method: "$context.httpMethod", path: "$context.resourcePath", status: "$context.status", latencyMs: "$context.responseLatency", waf: "$context.wafResponseCode" }),
        ),
      },
      defaultCorsPreflightOptions: { allowOrigins: [props.setmoOrigin], allowMethods: ["GET", "POST", "PUT"], allowHeaders: ["authorization", "content-type"] },
    });
    const validator = api.addRequestValidator("BodyAndParams", { validateRequestBody: false, validateRequestParameters: true });
    const route = (parent: apigw.IResource, method: string, target: lambda.IFunction) => parent.addMethod(method, new apigw.LambdaIntegration(target), { requestValidator: validator });
    const v1 = api.root.addResource("v1");
    const callsRes = v1.addResource("calls");
    route(callsRes, "GET", viewer);
    route(callsRes, "POST", intake);
    const oneCall = callsRes.addResource("{id}");
    route(oneCall, "GET", viewer);
    route(oneCall.addResource("assign"), "POST", viewer);
    route(v1.addResource("uploads"), "POST", intake);
    const customer = v1.addResource("sync").addResource("customers").addResource("{customerId}");
    route(customer, "PUT", sync);
    route(customer.addResource("roster"), "PUT", sync);
    const callrailRes = customer.addResource("callrail");
    for (const m of ["PUT", "GET", "DELETE"]) route(callrailRes, m, sync);
    route(api.root.addResource("hooks").addResource("{source}").addResource("{customerId}"), "POST", intake);

    // A firewall in front of the API. The common rule set's 8 KB body limit is
    // only counted: posted transcripts are legitimately larger.
    const waf = new wafv2.CfnWebACL(this, "Waf", {
      scope: "REGIONAL",
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "realcalls-waf", sampledRequestsEnabled: false },
      rules: [
        managedRule("AWSManagedRulesCommonRuleSet", 1, [{ name: "SizeRestrictions_BODY", actionToUse: { count: {} } }]),
        managedRule("AWSManagedRulesKnownBadInputsRuleSet", 2),
        managedRule("AWSManagedRulesAmazonIpReputationList", 3),
        {
          name: "RateLimitPerIp",
          priority: 4,
          action: { block: {} },
          statement: { rateBasedStatement: { limit: 1000, aggregateKeyType: "IP" } },
          visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "realcalls-rate", sampledRequestsEnabled: false },
        },
      ],
    });
    new wafv2.CfnWebACLAssociation(this, "WafApi", { resourceArn: api.deploymentStage.stageArn, webAclArn: waf.attrArn });
    const wafLogs = new logs.LogGroup(this, "WafLogs", { logGroupName: "aws-waf-logs-realcalls", retention: logs.RetentionDays.THREE_MONTHS, encryptionKey: dataKey, removalPolicy: RemovalPolicy.RETAIN });
    new wafv2.CfnLoggingConfiguration(this, "WafLogging", {
      resourceArn: waf.attrArn,
      logDestinationConfigs: [wafLogs.logGroupArn],
      redactedFields: [{ singleHeader: { Name: "authorization" } }],
    });

    // ---- schedules and events ----
    new events.Rule(this, "RecordingUploaded", {
      eventPattern: { source: ["aws.s3"], detailType: ["Object Created"], detail: { bucket: { name: [inbox.bucketName] }, object: { key: [{ prefix: "recordings/" }] } } },
      targets: [new targets.LambdaFunction(transcribe)],
    });
    new events.Rule(this, "TranscribeFinished", {
      eventPattern: { source: ["aws.transcribe"], detailType: ["Transcribe Job State Change"], detail: { TranscriptionJobName: [{ prefix: "rc_" }], TranscriptionJobStatus: ["COMPLETED", "FAILED"] } },
      targets: [new targets.LambdaFunction(transcribe)],
    });
    new events.Rule(this, "Hourly", { schedule: events.Schedule.rate(Duration.hours(1)), targets: [new targets.LambdaFunction(notifier)] });
    new events.Rule(this, "CallRailHourly", { schedule: events.Schedule.rate(Duration.hours(1)), targets: [new targets.LambdaFunction(callrail)] });
    new events.Rule(this, "Daily", { schedule: events.Schedule.cron({ hour: "8", minute: "15" }), targets: [new targets.LambdaFunction(sweeper)] });

    // ---- backups: 7 days, no more ----
    const vault = new backup.BackupVault(this, "Vault", { encryptionKey: dataKey, removalPolicy: RemovalPolicy.RETAIN });
    const plan = new backup.BackupPlan(this, "Backups", {
      backupVault: vault,
      backupPlanRules: [new backup.BackupPlanRule({ ruleName: "daily-7-days", scheduleExpression: events.Schedule.cron({ hour: "7", minute: "0" }), deleteAfter: Duration.days(7) })],
    });
    plan.addSelection("Tables", { resources: [backup.BackupResource.fromDynamoDbTable(calls), backup.BackupResource.fromDynamoDbTable(keys), backup.BackupResource.fromDynamoDbTable(audit)] });

    // ---- audit trail and threat detection ----
    const trailBucket = new s3.Bucket(this, "TrailLogs", {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: dataKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: "trail/",
      lifecycleRules: [{ transitions: [{ storageClass: s3.StorageClass.GLACIER, transitionAfter: Duration.days(90) }], expiration: Duration.days(6 * 365 + 2) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const trailLogs = new logs.LogGroup(this, "TrailCloudWatchLogs", { retention: logs.RetentionDays.ONE_YEAR, encryptionKey: dataKey, removalPolicy: RemovalPolicy.RETAIN });
    new cloudtrail.Trail(this, "Trail", {
      trailName,
      bucket: trailBucket,
      encryptionKey: dataKey,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      sendToCloudWatchLogs: true,
      cloudWatchLogGroup: trailLogs,
    });
    new guardduty.CfnDetector(this, "GuardDuty", { enable: true, findingPublishingFrequency: "FIFTEEN_MINUTES" });

    // ---- alarms ----
    const alerts = new sns.Topic(this, "Alerts", { masterKey: dataKey, enforceSSL: true });
    if (props.alertEmail) alerts.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const alarm = (id: string, metric: cw.IMetric, description: string) =>
      new cw.Alarm(this, id, { metric, threshold: 0, comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 1, alarmDescription: description, treatMissingData: cw.TreatMissingData.NOT_BREACHING }).addAlarmAction(new cwActions.SnsAction(alerts));
    alarm("DlqAlarm", dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }), "A call failed 4 times and is in the dead-letter queue");
    alarm("ProcessorErrors", processor.metricErrors({ period: Duration.minutes(5) }), "The call processor is failing");
    alarm("Api5xx", api.metricServerError({ period: Duration.minutes(5) }), "The real-call API returned 5xx errors");

    new CfnOutput(this, "ApiUrl", { value: api.url });
    new CfnOutput(this, "InboxBucket", { value: inbox.bucketName });
    new CfnOutput(this, "CallsTable", { value: calls.tableName });
  }
}

function managedRule(name: string, priority: number, overrides: { name: string; actionToUse: { count: object } }[] = []): wafv2.CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    overrideAction: { none: {} },
    statement: { managedRuleGroupStatement: { vendorName: "AWS", name, ...(overrides.length ? { ruleActionOverrides: overrides } : {}) } },
    visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: name, sampledRequestsEnabled: false },
  };
}
