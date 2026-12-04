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
- [ ] New AWS account in the company's name; root MFA; billing alert ([AWS-SETUP.md](AWS-SETUP.md))
- [ ] Accept the AWS BAA in AWS Artifact
- [ ] AI services opt-out policy (all services)
- [ ] Bedrock model access for Anthropic models (use-case form); raise quotas if they start low
- [ ] Deploy access for the build (an IAM Identity Center user or role); AWS CLI on the build machine
- [ ] Attorney: customer BAA + real-call terms
- [ ] Cyber/breach insurance quote
- [ ] **Make the GitHub repo private** before any real call flows (it's public; the box's code lives there)
- [ ] HIPAA basics: security officer (Adam), yearly risk review, incident plan, training

### Phase 1: box + intake (~2.5 weeks), in progress
- [x] Masking engine `src/mask` (ff7705f): 14 tests
- [x] Grader `src/grade`: quick check + grade on Bedrock, rubrics copied from SetMo, privacy-check leftovers masked and notes scrubbed. 5 tests with a stand-in model.
- [x] Pipeline core `src/pipeline`: BAA gate, filters, staff matching, `processCall` (dependency-injected). 6 tests with an in-memory store: nothing real reaches a model, the kept transcript is masked, and its key restores it exactly.
- [x] Infrastructure `infra/` (CDK). `pnpm synth` is clean under cdk-nag's HIPAA Security and AWS Solutions packs: 130 resources. Deliberate exceptions are acknowledged with reasons in `infra/nag.ts` and next to resources in `infra/stack.ts`.
- [ ] AWS adapters `src/aws`: Comprehend detector (chunked under its 100 KB limit), DynamoDB store, KMS envelope for keys, Transcribe start/finish, S3 presign
- [ ] Lambda handlers `src/handlers`: stubs with written specs exist (intake, processor, transcribe-done, viewer, sync, notifier, sweeper); build them on the adapters
- [ ] Intake: uploads, Calls API, GHL moved in (no customer GHL calls exist, so nothing to migrate)
- [ ] Per-customer counting, monthly cap + alert, BAA gate, auto-delete, access log
- [ ] Role-play test calls with planted fake names, numbers and dates; masking misses fixed before any real call
- [ ] First deploy to the new account; confirm the open questions below

### Phase 2: screens (~1 week)
- [ ] SetMo: real-call settings + BAA record per account (Platform → account → Real calls)
- [ ] SetMo: roster + settings sync to the box (HMAC)
- [ ] SetMo: the viewer pass (ES256 JWT), two-step sign-in required (Supabase MFA, free)
- [ ] SetMo: Real calls list + call page (data loaded from the box in the browser), "Who took this call?" list
- [ ] SetMo: `/api/realcalls/numbers` receiver → recommendations + notices (no patient details)

### Phase 3: CallRail (3–4 days)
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

## Open questions to confirm on the first deploy

1. Sonnet 4.6 on `bedrock-runtime` with `messages.parse` + `output_config` (structured output) works. If `effort` is refused, set `BOX_GRADE_EFFORT=""`.
2. AWS's HIPAA-eligible list covers the exact Bedrock setup, with data retention set to none.
3. Comprehend's PII detection quality on real dental calls, in English and Spanish.
4. CallRail: do healthcare (HIPAA) accounts allow API keys and webhooks? Are recordings dual-channel?
5. Real grading token usage, measured on test calls (replacing the estimates in the cost table).

## Log

- **2026-12-04:**
  - Adam approved building.
  - Masking engine committed (ff7705f).
  - Grader + rubric export + docs (21ba835).
  - Pipeline core + CDK infrastructure; synth clean under the HIPAA rules.
- **2026-12-03:** Locked-box plan proposed and costed.
