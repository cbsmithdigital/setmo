# Real-call box: decisions

Newest first. "Adam" entries are the product owner's calls. The others are engineering choices, made within those calls.

## 2026-12-04

- **Adam: mock up per-location views.** He asked whether there's an interface to show the data per location. After the proposal (location page, group page, call-center view), he said "Yes, please mock those up."
  - Live, made-up: /foreal/location (Cedar Ridge Dental) and /foreal/group (Canyon Peak Dental Group, 8 locations), SetMo 8a949d9.
  - They assume booked counts in the daily totals and box-side booking by kind of call. They show averages only from 3 graded calls.
  - Not built yet.

- **Adam: Claude's limits at a fourth of the proposal.** "Lets do a fourth of that production limit. thats way more than we need now." Sonnet 4.6: 13 requests and 100,000 tokens per minute. Haiku 4.5: 13 requests and 50,000 tokens per minute (US cross-Region, us-east-1).
  - The new account starts at 0, and Service Quotas refuses values below AWS's default. So they go through an AWS Support case that Adam opens.

- **Adam approved Anthropic's use-case form:** Grow Dental LLC, https://growdental.ai, Healthcare, external users. The use-case text names who sees the results (the customers' staff and our team) and says details are masked and the BAA is accepted.
  - Submitted with `put-use-case-for-model-access` from the Admin profile. It reads back identical.
  - intendedUsers is "1". AWS doesn't document the codes; a third party says "0" is internal. That's why the text states it plainly.

- **Adam approved the deploy ("go ahead with the box"). Alerts go to adam@growdental.ai.**
  - The first try failed creating the CloudTrail trail. CDK's Trail adds the bucket policy, not the KMS key policy.
  - Fix (1d4187c): the data key lets cloudtrail.amazonaws.com GenerateDataKey*/DescribeKey only for `trail/realcalls-trail` (aws:SourceArn + aws:SourceAccount). There's no encryption-context condition, so S3 default encryption done on CloudTrail's behalf works too.
  - The failed try's retained leftovers were checked empty, then removed: 3 tables, 3 buckets, 11 log groups and the backup vault. Two had fixed names (the WAF log group and the vault) and would have blocked a retry. Its 3 keys were scheduled for deletion (7 days, 2026-12-11).
  - Deployed from 1d4187c, then e6d9b33.

- **A detected date keeps its weekday.** On real Comprehend, the role-play calls leaked nothing but hid "Friday" inside "Friday the 13th".
  - Detected dates now lose only weekday words at their edges. Numbers and number words never come off, so a day of the month can't show.
  - The live check is `pnpm corpus:live`. The calls are in `src/mask/corpus.ts`.

- **Adam: the FoReal sample lives at https://setmo.growdental.ai/foreal.** SetMo serves it like the Team Care deck (proxy `DECKS` map, page in `setmo/public/setmo-foreal-sample.html`, open without login, `X-Robots-Tag: noindex`), so no DNS change was needed. setmo-foreal.vercel.app and setmo-real-call-sample.vercel.app forward to it. SetMo commit 404075c; rollback tag `setmo-rollback-2026-12-04`.

- **Adam created the AWS account and accepted the AWS BAA.** The AWS CLI v2 for the deploy was unpacked for Adam's Windows user from Amazon's signed MSI (`msiexec /a`, no admin install, not on PATH): `%LOCALAPPDATA%\Programs\AWSCLIV2\Amazon\AWSCLIV2\aws.exe`, version 2.43.3.

- **Adam: the real-call product is called FoReal.** On the sample call page he shares with clients for feedback (https://setmo-foreal.vercel.app, "FoReal by SetMo"): "I love that page... let's call it FoReal. I really like the call map you did." Whether SetMo's own Real calls menu and screens say FoReal too is still to confirm.
  - The call map (a timeline of the call marking the strong moment, the turning point and the missed close, each jumping to its transcript line) isn't built. To build it, the grader would mark moments with transcript positions.

- **CallRail is pulled hourly, not pushed by webhook.** CallRail's docs, checked 2026-12-04:
  - It never re-sends a webhook, and repeated failures can switch the integration off. A poller was needed anyway.
  - The webhook signing key is per company, shared with every other webhook consumer, and visible to the practice's admins.
  - Pulling needs only a read-only key and no setup inside CallRail. Grading feedback doesn't need minutes-fast delivery.
- **CallRail gates on `hipaa_account`.** CallRail's terms forbid patient data without a Healthcare plan and its BAA, so the box checks CallRail's own flag on connect and on every run.
- **CallRail recordings go through Amazon Transcribe, not CallRail's transcripts.** Through the API, transcripts need Premium Conversation Intelligence (since 2026-05-21), they're English-only on HIPAA accounts, and on the basic Healthcare plan recording and transcripts are off by default.
- **Phone-system keys get their own KMS key** (`realcalls/source-credentials`), apart from mask keys. The viewer can open mask keys; it can't open a CallRail key.
- **Staff emails reach the box only as SHA-256 hashes** (`email:<hash>` in the roster's phone-system ids), enough to match CallRail's `agent_email`.

- **The monthly limit's emails come from SetMo, not the box.** SetMo already has the account's admins, its email sender (Resend) and the limit itself, and the box's numbers give it the month's count. The box never sends email. At 80% and at the limit, once each a month (a conditional-update claim, so a burst of messages sends one email); the SetMo team gets a copy so Adam can offer more.

- **SetMo's numbers: daily totals, shared skills only, replaced by day.** Replaces the hourly per-staff batch of averages.
  - **Shared skills only** (rapport, listening, objections, confidence, closing). The batch carried type-specific skills, such as a denture-only skill, which with an hour's timing says what a caller phoned about. That broke the "no call types" rule.
  - **Days, not hours.** SetMo's analytics periods are whole days.
  - **Sums with counts, not averages,** so a manager's "who took this call?" moves the call's numbers between people, from the not-yet-matched bucket to the person. The old batch never followed an assignment.
  - **The last 62 days re-sent every hour, each message replacing its days.** Idempotent: a send that SetMo stored but the box didn't hear back about can't double-count, which the outbox could.
  - SetMo's reader and planner are pure (`setmo/src/lib/realcalls-numbers.ts`); the box's tests run them on the box's own messages.
- **Duplicate queue deliveries are skipped** when the call already has a record (no second grade, cap count or total).
- **Real-call training recommendations mirror practice ones:** a shared skill under 4.0 across at least 3 real calls in 30 days gets the published training for that skill, unless one is active for it. Setters only. Marked `fromRealCalls`: the baseline and the after-training score are measured on real calls, so Training impact shows whether real calls moved.

- **AWS sign-up: the root-email path on the Paid plan.** AWS now offers a quick sign-up (AWS Builder ID, no root user) that its own docs say not to use for HIPAA or other regulated workloads. Its free plan can't accept the HIPAA BAA in Artifact and lacks Transcribe, Organizations, IAM Identity Center, GuardDuty and cross-Region features (so no `us.` Claude profiles). Activating advanced features afterwards can't be undone and leaves a Builder-ID-owned project account. AWS-SETUP step 1 says which path to take and how to tell (AWS Account Management + Billing guides, fetched 2026-12-04).
- **Claude access: the owner sends one playground message per model, and the box's roles stay `bedrock:InvokeModel`-only.** Sonnet 4.6 and Haiku 4.5 still need Anthropic's first-time-use form (models from Opus 4.7 on don't). The first invocation of each model starts its AWS Marketplace subscription, which needs `aws-marketplace:Subscribe`, `Unsubscribe` and `ViewSubscriptions` on the caller, and only the first time. Granting those to Lambda roles for a one-time event isn't worth it (Bedrock user guide, "Access Amazon Bedrock foundation models", fetched 2026-12-04).

- **A real-call "customer" is a Platform account:** an organization, or a single practice's office id when it has no organization. That id is the box's customer id.
- **SetMo signs passes with node:crypto** (ES256, IEEE P1363 signatures), no new dependency. The signing module is pure, so the box's tests import it and verify both directions.
- **No real-call access during View as.** Platform staff can't open patient data by viewing as someone.
- **Real-call setup is super-admin only** (BAA record, keys), and every action goes to the admin log. Keys and webhook secrets are shown once and never stored or logged.

- **Masking reads conversations, not lines:**
  - A turn that ends by asking for a birthday, number, ID, email or name makes the start of the next turn an answer to mask.
  - Any name found (by rules or the detector) is masked everywhere it's said in the call.
  - Overlapping finds merge into one label.
  - These came from the role-play corpus, which is now a standing test suite: every miss found later becomes a new case.
- **Flat transcripts are split after masking,** by Claude Haiku, never before: the splitter only ever sees labels. A split that changes any word is discarded.
- **Credentials reach the box as SHA-256 hashes only:** integrator API keys and GHL/CallRail webhook secrets. SetMo shows a key once when it's made. The box can check a key but can't recover it.
- **Intake refuses a customer without a BAA before storing anything,** and the pipeline checks again.
- **Viewer:**
  - names on screen within the window (if allowed)
  - labels within the window when names are off
  - plain words after the window
  - Lists never carry names.
  - Every view and assignment is logged (6 years).
- **SetMo's numbers are hourly batches per staff member,** cleared only once SetMo accepts them. They carry no call ids, outcomes, call types or times.

- **Infrastructure as code: AWS CDK in TypeScript** (`infra/`), checked on every synth by cdk-nag's HIPAA Security and AWS Solutions packs (cdk-nag v3, CDK's Validations API). Deliberate exceptions carry reasons in the code:
  - **No VPC for the functions.** They reach only AWS service endpoints over TLS with SigV4, plus SetMo over HTTPS. A VPC with the interface endpoints these services need would add about $100/mo fixed with no reduction in data exposure. Revisit if a customer requires it.
  - **No point-in-time recovery on the tables.** It would keep deleted transcripts 35 days; AWS Backup keeps 7.
  - **Inbox unversioned.** Deleted has to mean deleted.
  - **No reserved concurrency.** New accounts may have a limit of 10. The processor is capped by its queue's maxConcurrency (5) instead.
  - **Shared HMAC secrets rotated manually,** yearly, with SetMo.
  - **No API caching.** Responses can carry patient data and are no-store.
  - **Auth inside the functions:** viewer pass, HMAC, hashed API keys, webhook secrets. Callers aren't Cognito users.
- **Lambda runtime Node.js 24 (LTS),** matching the build machine and tests.
- **Raw calls wait in an S3 inbox,** not in the queue. Queue messages carry only ids.
- **Pipeline order** (`src/pipeline/process.ts`): BAA gate → filters → mask → quick check → staff match → grade → finalize → store.
  - A call that isn't an opportunity is counted but its transcript isn't kept (minimum necessary).
  - Caps count per UTC calendar month.

- **Adam: build it.** "Let's go ahead and start building this structure out." That accepts the locked-box design (AWS account under Amazon's BAA) over HIPAA upgrades on Vercel, Supabase and Sentry.
- **Defaults pending Adam's explicit OK** (both are per-customer settings):
  - Keep window: masked transcript + key 30 days by default, adjustable 7–60 per customer.
  - Real names on screen during the window, for managers and the staff member on the call. This follows Adam's "un mask it as we send it back." Can be switched off per customer, which always shows "the caller."
- **Code location:** `realcalls/`, its own package beside `setmo/` (own dependencies and lockfile, no effect on the Vercel build), on branch `realcalls-box` until it's ready to merge.
- **Rubrics are copied, not imported:** `scripts/export-rubrics.ts` loads SetMo's pack registry and its `goodCallSection`, and writes `src/grade/rubrics.json`. Real calls get word-for-word the rubric text practice calls get, without pulling SetMo's type graph (Prisma, realism) into the box. `pnpm rubrics:check` catches drift.
- **Grader prompt mirrors SetMo's live-call scorer** (outcome taxonomy, transcription caveats), with three changes:
  - each call type's rubric (today's GHL path always grades implant)
  - incoming vs outgoing framing
  - a privacy check that lists anything still readable
- **Partial grades are refused** (missing rubric skill → retry), as SetMo's scorer does.
- **Bedrock SDK pinned to major 0** (`@anthropic-ai/bedrock-sdk` 0.36, on `@anthropic-ai/sdk` 0.137). Anthropic's Bedrock page: the latest SDK sends API version `2026-10-21`, which 4.6-and-earlier models reject on Bedrock. Version 0.36 sends `bedrock-2023-05-31`.
- **US inference profiles** (`us.` prefix): processing stays in us-east-1, us-east-2 and us-west-2, at a 10% premium over global. Haiku 4.5 requires a profile id; the bare id isn't accepted.
- **Structured output via `messages.parse` + `zodOutputFormat`**, like SetMo. Two things to confirm on the first deploy:
  1. Sonnet 4.6 on `bedrock-runtime` accepts the Messages call with `output_config`. One AWS model card says Messages isn't supported for Sonnet 4.6, while Anthropic's page says use the pinned SDK.
  2. `effort` is accepted. If it isn't, set `BOX_GRADE_EFFORT=""`.

## 2026-12-03

- **Adam's answers to the Dec 2 plan:**
  - no audio kept
  - managers and the staff member see real-call grades
  - calls with no known staff member are graded at practice level and assigned later
  - first sources: upload, Calls API, CallRail; cloud folders after
  - no Weave partner application until a client uses Weave
  - his attorney reviews the BAA and terms
  - pricing waits for the first paying customer, but costs must be lined out first so it's profitable from day 1
  - as cheap and simple as possible, minimal patient data, masked before the AI, unmasked on the way back
  - transcripts are the usual input
- **Locked box proposed** (the 14:20 MT message): all real-call data and processing in one AWS account under Amazon's free BAA. This cut fixed costs from about $1,130/mo plus Supabase's add-on to about $30/mo. Per call: about 6–7¢ from a transcript, 9–10¢ from a recording.
- **Masking honesty:** masking isn't de-identification (AWS says so of its own redaction). It minimizes what the model sees; containment is what limits scope.
- **Masking pipeline:**
  1. known caller values
  2. pattern rules
  3. Comprehend `DetectPiiEntities`
  4. the keep-list (staff, practice, doctors, weekdays and times)
  - steady labels plus a separately encrypted key
  - the grader reports leftovers, which are masked and logged as misses (counts only)
- **Retention proposal:** masked transcript + key 30 days; grades kept; audio deleted within minutes (S3 rule: 1 day); backups 7 days.
- **Only staff-level numbers leave the box:** skill scores (recommendations) and counts (notices, usage). Never call words, outcomes, call types or times. They're sent as hourly batches so no per-call timing leaks.

## 2026-12-02

- Plan for grading real calls from any phone system: one shared pipeline, GHL moved onto it. People are matched by phone-system user, then line, then greeting, then an unassigned queue.
- Protections: a BAA gate, two-step sign-in for real-call viewers, auto sign-out, an access log kept 6 years, encrypted credentials, no patient data in logs, email or push, and deletion on request or at contract end.

## 2026-09-01

- **Adam: HIPAA standard for every client.** No separate "non-HIPAA" real-call path. Practice calls use fictional patients, so they're unaffected.
