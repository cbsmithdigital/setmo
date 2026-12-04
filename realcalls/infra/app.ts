// The box's CDK app. `pnpm synth` builds the CloudFormation template and runs
// cdk-nag's HIPAA Security and AWS Solutions rule packs over every resource
// (CDK's Validations API); any finding fails the synth unless it's
// acknowledged in infra/nag.ts with a reason.
import { App, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks, HIPAASecurityChecks } from "cdk-nag";
import { RealCallsStack } from "./stack";
import { acknowledgeFindings } from "./nag";

const app = new App();
const stack = new RealCallsStack(app, "SetMoRealCalls", {
  // The account comes from the deploy credentials; the box runs in us-east-1.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: "us-east-1" },
  setmoOrigin: app.node.tryGetContext("setmoOrigin") ?? "https://setmo.growdental.ai",
  setmoNumbersUrl: app.node.tryGetContext("setmoNumbersUrl") ?? "https://setmo.growdental.ai/api/realcalls/numbers",
  alertEmail: app.node.tryGetContext("alertEmail"),
  description: "SetMo real-call box: intake, masking, grading and storage of real patient calls (HIPAA, Amazon BAA)",
});
acknowledgeFindings(stack);
Validations.of(app).addPlugins(new HIPAASecurityChecks(app, { verbose: true }));
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
