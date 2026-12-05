# Real-call box: build status

Update this file whenever the build moves. It's the first thing to read when picking the work back up. Design: [ARCHITECTURE.md](ARCHITECTURE.md). Why: [DECISIONS.md](DECISIONS.md). AWS steps for the account owner: [AWS-SETUP.md](AWS-SETUP.md).

## Where the work is

- **Branch:** `realcalls-box` (pushed to GitHub). Not merged to `main`, so it isn't deployed. SetMo's live app is untouched.
- **Local worktree** used so far: `C:/Users/adam_/Documents/wt-realcalls`.
  - The main checkout (`DentalTraining/`) sits on another branch with uncommitted work. Leave it alone.
  - To recreate the worktree: `git worktree add ../wt-realcalls realcalls-box`
- **Package:** `realcalls/` (own `package.json` and lockfile).
  - `pnpm install` inside it.
  - `pnpm test` runs all tests, made-up calls only.
  - `pnpm typecheck`
  - `pnpm rubrics:export` / `pnpm rubrics:check` copy or verify SetMo's rubrics. These need `setmo/node_modules`: run `pnpm install` in `setmo/` first.

## Phases

### Phase 0: paperwork (Adam), alongside the build
- [x] New AWS account in the company's name, on the root-email sign-up and the **Paid plan** (the quick Builder ID sign-up and the Free plan can't take the BAA); root MFA; billing alert ([AWS-SETUP.md](AWS-SETUP.md)). Adam, 2026-12-04.
- [x] Accept the AWS BAA in AWS Artifact. Adam, 2026-12-04.
- [x] AI services opt-out policy (all services). Adam, 2026-12-04; the account's effective policy reads optOut.
- [ ] Claude in Bedrock. Anthropic's form submitted 2026-12-04 from the CLI with Adam's answers (Admin profile); both models' Marketplace agreement AVAILABLE. **Blocked:** the new account's quotas for both models are 0 (`Too many tokens per day`), and Service Quotas refuses requests below the default, so Adam opened AWS Support case 179643969700619 on 2026-12-04 (text in AWS-SETUP step 4) for Sonnet 4.6 13 RPM / 100,000 TPM and Haiku 4.5 13 RPM / 50,000 TPM. When granted: send each model a first message (Admin profile), then grade the role-play calls.
- [x] Deploy access: IAM Identity Center (Admin + RealCallsDeploy), profiles `realcalls-admin` / `realcalls-deploy` (sso-session `realcalls`) in `~/.aws/config` on the build machine; `cdk bootstrap` done with termination protection (2026-12-04).
- [x] AWS CLI on the build machine: v2.43.3 unpacked for Adam's Windows user, no admin install, not on PATH: `%LOCALAPPDATA%\Programs\AWSCLIV2\Amazon\AWSCLIV2\aws.exe` (2026-12-04)
- [ ] Attorney: customer BAA + real-call terms
- [ ] Cyber/breach insurance quote
- [ ] **Make the GitHub repo private** before any real call flows (it's public; the box's code lives there)
- [ ] HIPAA basics: security officer (Adam), yearly risk review, incident plan, training

### Phase 1: box + intake (~2.5 weeks), in progress
- [x] Masking engine `src/mask` (ff7705f): 14 tests
- [x] Grader `src/grade`: quick check + grade on Bedrock, rubrics copied from SetMo, privacy-check leftovers masked and notes scrubbed. 5 tests with a stand-in model.
- [x] Pipeline core `src/pipeline`: BAA gate, filters, staff matching, `processCall` (dependency-injected). 6 tests with an in-memory store: nothing real reaches a model, the kept transcript is masked, and its key restores it exactly.
- [x] Infrastructure `infra/` (CDK). `pnpm synth` is clean under cdk-nag's HIPAA Security and AWS Solutions packs: 130 resources. Deliberate exceptions are acknowledged with reasons in `infra/nag.ts` and next to resources in `infra/stack.ts`.
- [x] AWS adapters `src/aws`, tested against stand-in AWS clients:
  - Comprehend detector (chunked under 100 KB, code-point offsets)
  - DynamoDB store (one transaction per graded call; key in its own table; expiry honored on read)
  - KMS envelope (call id bound as context)
  - S3 inbox + presign, SQS, cached secrets
- [x] Speakers `src/grade/speakers.ts`: transcription labels become staff / caller; flat transcripts are split by Claude Haiku on the masked text, and the split is verified.
- [x] Handlers (`src/handlers`), built and tested:
  - **intake:** Calls API + GHL push; BAA gate; office resolution; de-dupe with release on failure
  - **processor:** partial-batch failures
  - **sync:** HMAC, five-minute window, credential hashes only
  - **viewer:** ES256 pass with MFA and age check; office/staff scoping; names on screen / labels / plain words; audit log; manager assignment
  - **notifier:** hourly, HMAC: each customer's last 62 days of per-day, per-person totals (shared skills only), in whole-day messages that replace those days in SetMo
  - **processor:** a message delivered twice is skipped when the call already has a record
  - **sweeper:** no-op; TTL and bucket expiry do the deleting
- [x] Role-play calls with planted fake details (`src/mask/corpus.test.ts`): 9 calls, English and Spanish, spoken numbers, emails, birthdays, IDs, answers in the next turn, an all-lowercase transcript. They found and fixed four misses:
  1. "born" without "on"
  2. answers in the next turn
  3. a name learned mid-call
  4. partly-claimed spoken emails
- [x] Recordings:
  1. `POST /v1/uploads` returns a presigned PUT (5 min); the call details wait in `pending/`.
  2. S3 → EventBridge → the `transcribe` function starts the job (speaker labels; English/Spanish picked automatically unless given).
  3. When the job finishes, turns are written to the inbox, the call is queued, and the recording, raw transcript, pending details and job record are deleted.
  4. A failed job records the call as `failed`.
  - To confirm on the first deploy: Transcribe reads and writes the bucket with the function's own permissions (forward access sessions).
- [x] CallRail (Phase 3, built early): hourly pull with the practice's read-only key; Healthcare-plan gate; recordings through Transcribe; office by company; staff by hashed email. See ARCHITECTURE.md, "CallRail", and "Connecting a CallRail practice" below.
- [x] Monthly limit emails (SetMo side, `checkRealCallCap` in `setmo/src/lib/realcalls.ts`): at 80% of the account's monthly limit and when it's reached, once each a month. They go to the account's admins (group admins for an organization, office admins for a single practice), with a copy to the SetMo team (`SETMO_ALERT_EMAILS`). Counted from the box's numbers (graded calls on days this month, UTC). Counts only, no call details.
- [x] First deploy, 2026-12-04: stack `SetMoRealCalls` (154 resources), alerts to Adam's email (he confirms the subscription). The first try failed creating the trail (the data key didn't allow CloudTrail; fixed in 1d4187c); its empty leftovers were removed and the three unused keys scheduled for deletion (7 days). Redeployed from e6d9b33. Verified: 9 functions, trail logging, GuardDuty on, unsigned API calls refused (401/403).
- [x] Role-play calls through real Comprehend (`AWS_PROFILE=realcalls-admin pnpm corpus:live`): no leaks; one over-mask ("Friday the 13th" as one date) fixed by keeping weekday words out of detected dates. 9/9 clean.
- [ ] Open questions 1 and 5 below, once Claude's limits are raised

### Phase 2: screens (~1 week), in progress on the same branch
SetMo-side code lives in `setmo/` on `realcalls-box`. It's not merged, so the live app and database are untouched. Merging needs a schema push (3 new tables; SetMo's `db:push` turns on RLS) and the env vars below.
- [x] Prisma models: `RealCallAccount` (settings + BAA record per account; account = organization id or single-practice office id, as in Platform → Accounts), `RealCallApiKey` (hashes only), `RealCallStaffStat` (the box's numbers)
- [x] `src/lib/realcalls.ts`: box settings + roster (GHL location and user ids included), signed sync, viewer pass, numbers receiver. `src/lib/realcalls-crypto.ts`: pure signing, cross-checked by the box's `setmo-compat.test.ts`.
- [x] Platform → account → **Real calls** card (super admins): BAA record, settings, Calls API keys (shown once), GHL webhook link (shown once), sync status. `POST /api/platform/realcalls` (admin-logged).
- [x] `GET /api/realcalls/pass`: ES256, 10 minutes, no-store. Never issued during View as. Requires Supabase AAL2 (two-step sign-in).
- [x] `POST /api/realcalls/numbers`: HMAC; keeps only the account's offices and people and the shared skills; each message replaces its days (pure reader + planner in `src/lib/realcalls-numbers.ts`)
- [x] Two-step sign-in: `TwoStepGate` (Supabase MFA, authenticator app). First time: scan a QR code and confirm a code. After that: a code whenever the session isn't AAL2. To check on the first deploy: TOTP MFA is enabled in the Supabase project (it's on by default).
- [x] Real calls screens (`/realcalls`, `/realcalls/[id]`; `RealCallsApp`):
  - Calls load in the browser straight from the box with the pass.
  - Managers pick an office; staff see their own calls.
  - The call page shows score, skills with reasons, wins and misses, stronger lines, outcome, the transcript (real names only on screen), and "Who took this call?" assignment.
  - In the menu, "Live calls" becomes "Real calls" when they're on; staff get "My real calls".
  - The box's viewer now sends CORS headers for SetMo's origin.
- [x] Use the numbers (`src/lib/realcalls-stats.ts`), shown only where real calls are on for the office:
  - **Team page:** a Real calls column (average and count this period), plus a note when calls aren't matched to anyone yet, linking to Real calls.
  - **Team-member page** (office and group drill-in): a Real calls card, with each shared skill beside the practice score and the biggest gap called out.
  - **Training recommendations from real calls** (`fromRealCalls`). Training impact measures those on real calls, and the office page says "on real calls".
  - Merging needs `RealCallStaffStat` in its new shape (the table isn't in production yet) and the new `recommendation.from_real_calls` column (additive, default false).

### Next ideas from the FoReal sample page (not built; Adam liked the page, 2026-12-04)
- The sample is at https://setmo.growdental.ai/foreal (made-up call), served by SetMo like the Team Care deck; setmo-foreal.vercel.app and setmo-real-call-sample.vercel.app forward to it. It shows what's built (score, skills with reasons, coaching, stronger lines, caller follow-up, masked transcript, real vs practice, real-call training recommendations) and some concepts.
- **Call map** (Adam: "I really like the call map"): the grader marks moments with transcript positions, and the call screen draws the timeline.
- Notes beside transcript lines, a "What the AI saw" switch, one-tap practice of the moment, assigning a training by hand, callback reminders, a weekly summary.
- **Location and group samples** (live 2026-12-04, SetMo 8a949d9): https://setmo.growdental.ai/foreal/location and /foreal/group, made-up. Building them for real would need:
  - **Booked counts in the daily totals:** calls booked and calls with a known outcome. These carry no patient details.
  - **Booking by kind of call:** a box-side total per location, served through the pass. SetMo's totals leave call type out on purpose.
  - **Local days:** totals by each location's own day instead of UTC days.
  - **Small-number rule:** averages only show once a person or location has 3 graded calls.
  - **Screens:** a location page and a group page in SetMo, and later a call-center view by office served and by agent.

### Phase 3: CallRail: built (on the branch)
- Box: `src/sources/callrail.ts` (client), `src/handlers/callrail.ts` (hourly), sync routes `/v1/sync/customers/{id}/callrail` (PUT connect, GET status, DELETE), sealed key (`CRED#callrail`, KMS key `realcalls/source-credentials`), cursor (`CURSOR#callrail`). 9 tests (8 against a stand-in CallRail, 1 SetMo cross-check).
- SetMo: Real calls card → CallRail (connect with account number + API key, match companies to offices, check, disconnect). `RealCallAccount.callrail*` fields (no key). Roster carries each person's email as a hash for CallRail's `agent_email`.
- To confirm with the first CallRail practice (CallRail's docs don't say): which ids the call list returns (`CAL…`/`COM…` or numbers); whether `agent_email` is filled for their setup; whether the MP3 keeps two channels (Transcribe could then use channel identification); that the S3 recording link needs no key.
### Phase 4: cloud folders (3–5 days, when a customer needs them)
### Phase 5: others on request (RingCentral, Zoom Phone, Dialpad, GoTo; Weave once a client uses it)

## Operations (once deployed)

- **Rotating the shared HMAC secrets (yearly, or if one leaks):**
  1. Generate a new value in Secrets Manager.
  2. Set it in SetMo's environment as the second accepted value.
  3. Switch signing to it.
  4. Remove the old one a day later.
- **Deploy:** `pnpm synth`, then `npx cdk deploy`, with the deploy login from AWS-SETUP step 5. GuardDuty: if a detector already exists in the account, remove `GuardDuty` from the stack.
- **First deploy checklist:**
  1. Set the SSM parameter `/realcalls/setmo-pass-public-key` to SetMo's public key.
  2. Copy both HMAC secrets into SetMo's environment.
  3. Confirm the alert-email subscription (`-c alertEmail=...`).
  4. Check that both Claude models are usable: `aws bedrock get-foundation-model-availability --model-id <id>` shows the agreement available. If the processor gets `AccessDeniedException`, AWS-SETUP step 4 (form + first playground message) wasn't finished.
- **Connecting SetMo** (Vercel env, Production):
  - `REALCALLS_API_URL`: the API URL output, e.g. `https://<id>.execute-api.us-east-1.amazonaws.com/prod`. Signatures cover the path from `/v1` on; the stage prefix isn't signed.
  - `REALCALLS_SYNC_SECRET`: the box's SyncHmacSecret value
  - `REALCALLS_NUMBERS_SECRET`: the box's NumbersHmacSecret value
  - `REALCALLS_PASS_PRIVATE_KEY`: an EC P-256 private key in PKCS#8 PEM, on one line with `\n`. Its public key (SPKI PEM) goes in the SSM parameter. Make the pair with `openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt` (private) and `openssl ec -pubout` (public).

## Connecting a CallRail practice
1. The practice is on a CallRail **Healthcare plan** with CallRail's BAA signed, and call recording is on for their tracking numbers. The box refuses anything else.
2. In CallRail, they add a user just for this (users are free), then create an **API key** for it. Read-only is enough. A key stops working if its user is removed.
3. They send their 9-digit **account number** (it's in the CallRail dashboard's address after `/a/`) and the key, over a secure channel.
4. On Platform → the account → Real calls → CallRail: enter both and Connect. The box checks the key and the plan with CallRail first.
5. Match each office to its CallRail company and Save offices. Calls on an unmatched company are skipped and counted.
6. "Check connection" shows the last hourly check: working, calls fetched, or what's wrong.

## Open questions to confirm on the first deploy

1. Sonnet 4.6 on `bedrock-runtime` with `messages.parse` + `output_config` (structured output) works. If `effort` is refused, set `BOX_GRADE_EFFORT=""`.
2. AWS's HIPAA-eligible list covers the exact Bedrock setup, with data retention set to none.
3. Comprehend's PII detection quality on real dental calls, in English and Spanish. (The role-play calls are clean on real Comprehend, 2026-12-04.)
4. CallRail: do healthcare (HIPAA) accounts allow API keys and webhooks? Are recordings dual-channel?
5. Real grading token usage, measured on test calls (replacing the estimates in the cost table).

## Log

- **2026-12-04:**
  - Box deployed to the new account (stack SetMoRealCalls, from e6d9b33 after a trail fix). Role-play calls clean on real Comprehend after the weekday fix. Anthropic's form submitted; Claude blocked by zero quotas on the new account (support case with Adam). Alert email waits for Adam's confirmation.
  - Adam created the AWS account and accepted the BAA. AWS CLI unpacked for his Windows user. Waiting on AWS-SETUP steps 3–5 and the portal URL, account ID and alert email.
  - FoReal sample moved to https://setmo.growdental.ai/foreal (SetMo 404075c, rollback tag `setmo-rollback-2026-12-04`); the vercel.app addresses forward to it.
  - FoReal sample page for client feedback (setmo-foreal.vercel.app). Adam named the product FoReal and wants the call map.
  - CallRail built: hourly pull (no webhooks), Healthcare-plan gate, recordings through Transcribe, sealed key with its own KMS key, SetMo setup on the Real calls card. Synth clean (no warnings); 76 box tests.
  - Monthly limit emails at 80% and 100% (SetMo side, from the numbers).
  - SetMo uses the numbers: Team page column + unmatched note, team-member card (real vs practice), real-call training recommendations measured on real calls. The numbers became daily, shared-skill totals that replace by day and follow reassignments; duplicate queue deliveries skipped. 67 box tests.
  - AWS-SETUP.md matched to AWS's current sign-up (root-email path, Paid plan), the one-button AI opt-out, and Bedrock's first-use access (form + one playground message per model).
  - Adam approved building.
  - Masking engine committed (ff7705f).
  - Grader + rubric export + docs (21ba835).
  - Pipeline core + CDK infrastructure; synth clean under the HIPAA rules (d80615d).
  - AWS adapters, speakers, the Calls API + GHL intake, sync, viewer, processor, notifier, the role-play corpus, and AWS-SETUP step 5 (deploy access). 53 tests.
  - Adam is setting up the AWS account on 2026-12-05.
  - Recordings path (uploads → Transcribe → queue). 58 tests.
  - SetMo side, stage 1: schema, library, platform card, pass and numbers routes. SetMo builds; 62 box tests including the SetMo cross-check.
  - SetMo side, stage 2: two-step sign-in gate, the Real calls screens, the menu switch; viewer CORS on the box. SetMo builds; 63 box tests.
- **2026-12-03:** Locked-box plan proposed and costed.
