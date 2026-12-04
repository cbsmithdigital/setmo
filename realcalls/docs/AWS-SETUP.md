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
Once 1–4 are done, tell Claude. It will send the exact steps for a deploy login (IAM Identity Center, with a permission set limited to deploying the box) and for installing the AWS command-line tool on the build computer. Don't share the root login or create long-lived access keys for the root user.
