# Setting up the AWS account (for the account owner)

The box needs its own AWS account. It holds real patient calls, so keep it separate from anything else. Plan on about an hour, plus however long AWS takes to activate the account (usually minutes, sometimes up to a day). Steps 1–4 have to be done by the account owner, because they accept legal terms and set up billing.

## 1. Create the account
AWS now has two ways to sign up. Use the one that creates a **root user email and password**. AWS's newer quick sign-up, where you sign in with an "AWS Builder ID" and never create a root user, isn't meant for HIPAA work: AWS says not to use it for regulated workloads, its free plan can't accept the HIPAA agreement, and switching an account from it later can't be undone.

1. Open https://signin.aws.amazon.com/signup?request_type=register
2. Enter the **root user email address** and the **AWS account name**, then click **Verify email address**.
   - Email: a company address that isn't tied to one person (for example aws@yourcompany).
   - Account name: the company's legal name.
   - If the page asks you to sign in with a Builder ID instead, or never asks for a root email and password, you're on the quick sign-up. Go back to the link above.
3. Enter the code AWS emails you, then set a strong root password.
4. **Account plan: choose the Paid plan.** The Free plan can't accept the HIPAA agreement (step 2) and leaves out services the box needs: Transcribe, Organizations, IAM Identity Center, GuardDuty, and the US routing the box uses for Claude. AWS's free-tier page says new accounts get the $100 starting credit on either plan.
5. **Contact information:** choose **Business** if asked, with the company's legal name and address. Read and accept the AWS Customer Agreement.
6. **Billing:** the company card.
7. **Phone check:** AWS texts a code to the number you enter.
8. **Support plan:** **Basic** (free) is fine to start.
9. Click **Complete sign up**. AWS emails you when the account is active.
10. Sign in as the root user. Open **Security credentials** and turn on **multi-factor authentication** (an authenticator app or a security key).
11. In **Billing and Cost Management → Budgets**, create a monthly budget with an email alert (for example $100 to start).

## 2. Accept the BAA
1. Open **AWS Artifact** (search "Artifact" in the console), then **Agreements**.
2. Under **Account agreements**, find the **AWS Business Associate Addendum** and accept it. Download a copy for your records.
3. Under the BAA, only HIPAA-eligible services may hold patient data. The box is built to use only those.

## 3. Turn off AI training on our data
By default, some AWS AI services (Transcribe and Comprehend among them) may keep content to improve themselves. One setting turns that off for all of them.
1. Open **AWS Organizations** and click **Create an organization**. A one-account organization is fine. This account becomes its management account.
2. Open **Policies → AI services opt-out policies**. If it's turned off, click **Enable AI services opt-out policies**.
3. Click **Opt out from all services**, then click **Opt out from all services** again on the confirmation page.

Bedrock isn't on that list because it never uses prompts or results for training.

## 4. Turn on Claude in Bedrock
Claude models switch on the first time they're used. There's no access request to file anymore; the old **Model access** page doesn't apply. The two models the box uses, Claude Sonnet 4.6 and Claude Haiku 4.5, still need two one-time things that are easiest to do yourself:
- Anthropic's short use-case form.
- A first message to each model. That first use sets up the model's AWS Marketplace subscription, which takes more access than the box's own functions have, on purpose.

1. Open **Amazon Bedrock** in **US East (N. Virginia)**, us-east-1 (region picker, top right).
2. Open **Model catalog**, choose **Claude Sonnet 4.6**, and open it in the **playground**.
3. When the Anthropic form appears, fill it in:
   - company name and website
   - intended users: **external** (the people who see the results are the customers' staff)
   - industry: healthcare
   - use case: "Grading dental front-desk phone calls to train staff. Personal details are masked before grading. HIPAA workload; the AWS BAA is accepted."
4. Send the playground a short message, such as "Hello". Never paste patient details there.
5. Do steps 2 and 4 again with **Claude Haiku 4.5**.
6. If the playground says access is denied, wait 15 minutes and try again. The form and the subscription can take that long to clear.
7. New accounts sometimes start with low limits. If **Service Quotas** shows a small requests-per-minute or tokens-per-minute limit for these models, request an increase.

**What happened on our account (2026-12-04).**
- The new console's **Workbench** never showed Anthropic's form. Sending "Hello" failed with "403 amazon.ergo-1.0 is not available for this account": the Workbench calls Amazon's own Ergo model, which the new account didn't have.
- So Claude submitted the form from this computer with `aws bedrock put-use-case-for-model-access`, using the Admin profile, after Adam approved the answers. It takes the form JSON base64-encoded. The keys are companyName, companyWebsite, intendedUsers, industryOption, otherIndustryOption and useCases.
- The first messages then failed with `Too many tokens per day`. The account's Claude quotas were **0**, and Service Quotas only accepts values above the default (10,000 requests and 6,000,000 tokens per minute). The fix is a case in **Support Center**: Create case → Account and billing. The request asks for, in us-east-1:
  - Cross-region requests per minute, Sonnet 4.6 (L-00FF3314): 13
  - Cross-region tokens per minute, Sonnet 4.6 (L-15B8E632): 100,000
  - Cross-region requests per minute, Haiku 4.5 (L-CCA5DF70): 13
  - Cross-region tokens per minute, Haiku 4.5 (L-58BE175A): 50,000

  Basic support can't open cases from the CLI.

## 5. Give the build deploy access
This sets up a sign-in that hands out short-lived logins. Claude can deploy from this computer, but only after you approve each sign-in in your browser. Nobody types or stores a password or access key. Don't share the root login, and don't create access keys for it.

**a. Turn on IAM Identity Center** (in us-east-1):
1. Open **IAM Identity Center** and click **Enable**. Your organization from step 3 makes this an organization instance.
2. **Settings → Authentication:** require multi-factor authentication every time someone signs in.
3. **Users → Add user:** your name and work email. You'll get an email to set a password and add MFA.
4. Copy the **AWS access portal URL** from the dashboard (it looks like `https://d-xxxxxxxxxx.awsapps.com/start`). Claude will need it.

**b. Two permission sets** (Permission sets → Create permission set):
1. **Admin:** predefined policy **AdministratorAccess**, session length 4 hours. It's used once, to prepare the account for deploys (CDK "bootstrap").
2. **RealCallsDeploy:** custom permissions with this inline policy, session length 4 hours. It can only deploy through the roles bootstrap creates:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": "sts:AssumeRole", "Resource": "arn:aws:iam::*:role/cdk-*" },
       { "Effect": "Allow", "Action": ["cloudformation:DescribeStacks", "cloudformation:DescribeStackEvents", "cloudformation:GetTemplate"], "Resource": "*" },
       { "Effect": "Allow", "Action": "ssm:GetParameter", "Resource": "arn:aws:ssm:us-east-1:*:parameter/cdk-bootstrap/*" }
     ]
   }
   ```

**c. Assign them:** AWS accounts → select the account → **Assign users or groups** → your user → both permission sets.

**d. The command-line tool on this computer:** done. Claude unpacked the **AWS CLI v2** (version 2.43.3) for your Windows user on 2026-12-04, from Amazon's signed installer, without an admin install: `%LOCALAPPDATA%\Programs\AWSCLIV2\Amazon\AWSCLIV2\aws.exe`. It isn't on PATH; Claude calls it by its full path.

**e. Then tell Claude** the portal URL and the 12-digit account ID (top right of the console). Claude will:
1. set up two sign-in profiles (`aws configure sso`); each sign-in opens your browser for you to approve
2. run the one-time bootstrap with the Admin profile
3. deploy the box with the RealCallsDeploy profile, with your OK, and the email that should get alarms

## Sources (checked 2026-12-04)
- Sign-up paths and what the quick sign-up and free plan leave out: AWS Account Management guide, "Sign up for AWS", "Create an AWS account" (advanced path), and "Supported AWS services for Sign up for AWS (new)"; AWS Billing guide, "Choosing an AWS Free Tier plan".
- Opting out of AI training: AWS Organizations guide, "Opt out from all supported AWS AI services".
- Claude access, the Anthropic form, and Marketplace subscriptions on first use: Amazon Bedrock user guide, "Access Amazon Bedrock foundation models"; AWS What's New, 2025-10-15, automatic enablement of serverless models.
