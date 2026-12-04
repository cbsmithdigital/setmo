# Setting up the AWS account (for the account owner)

The box needs its own AWS account. It holds real patient calls, so keep it separate from anything else. Plan on about an hour. Steps 1–4 have to be done by the account owner, because they accept legal terms and set up billing.

## 1. Create the account
1. Go to aws.amazon.com and click **Create an AWS Account**. Use a company email that isn't tied to one person (for example aws@yourcompany) and the company's legal name.
2. Pick the **Business** account type and add the company card.
3. Sign in as the root user. Open **Security credentials** and turn on **multi-factor authentication** (an authenticator app or security key).
4. In **Billing and Cost Management → Budgets**, create a monthly budget with an email alert (for example $100 to start).

## 2. Accept the BAA
1. Open **AWS Artifact** (search "Artifact" in the console), then **Agreements**.
2. Find the **AWS Business Associate Addendum** and accept it for this account. Download a copy for your records.
3. Under the BAA, only HIPAA-eligible services may hold patient data. The box is built to use only those.

## 3. Turn off AI training on our data
By default, some AWS AI services (Transcribe, Comprehend) may keep content to improve themselves.
1. Open **AWS Organizations** and create an organization. A one-account organization is fine.
2. Under **Policies**, enable **AI services opt-out policies**.
3. Create a policy that opts out of **all** services, and attach it to the organization root.

## 4. Turn on Claude in Bedrock
1. Open **Amazon Bedrock** in **US East (N. Virginia)**, us-east-1.
2. Under **Model access**, request access to **Anthropic Claude Sonnet 4.6** and **Claude Haiku 4.5**. Amazon asks a short use-case form for Anthropic models. Describe the use: grading dental front-desk phone calls for training; transcripts are masked; HIPAA, with the BAA accepted.
3. New accounts sometimes start with low limits. If **Service Quotas** shows a small requests-per-minute or tokens-per-minute limit for these models, request an increase.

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

**d. The command-line tool on this computer:** install the **AWS CLI v2** for Windows (Amazon's MSI installer, `AWSCLIV2.msi`). Or tell Claude to install it.

**e. Then tell Claude** the portal URL and the 12-digit account ID (top right of the console). Claude will:
1. set up two sign-in profiles (`aws configure sso`); each sign-in opens your browser for you to approve
2. run the one-time bootstrap with the Admin profile
3. deploy the box with the RealCallsDeploy profile, with your OK, and the email that should get alarms
