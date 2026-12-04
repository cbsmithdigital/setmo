# The real-call box

**Picking the work up?** Start with [docs/STATUS.md](docs/STATUS.md). Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Decisions: [docs/DECISIONS.md](docs/DECISIONS.md). AWS account steps: [docs/AWS-SETUP.md](docs/AWS-SETUP.md).

Grading of **real** patient calls, kept apart from the SetMo web app. Everything that touches a real call (intake, transcription, masking, grading, masked transcripts) runs in its own AWS account, under Amazon's BAA. The SetMo app (Vercel + Supabase) never receives call content.

```
Phone system / upload / Calls API
   │ transcript (usual) or recording
   ▼
┌──────────── the box: one AWS account, Amazon's BAA ────────────┐
│ 1. recording → transcript (Amazon Transcribe), audio deleted    │
│ 2. masking (src/mask): names, numbers, dates, addresses, IDs    │
│ 3. quick check, then Claude grades the masked call (Bedrock)    │
│ 4. kept: masked transcript + key (default 30 days), the grade   │
└──────┬───────────────────────────────────────────┬─────────────┘
       │ staff-level numbers only                  │ the call, straight to a
       ▼                                           ▼ signed-in viewer's browser
  SetMo app: skill scores, call counts       names filled back in on screen
```

## How it connects to SetMo

| Direction | What | Patient data? |
|---|---|---|
| SetMo → box | roster (staff ids, names, phone-system ids), the practice and doctor names to leave unmasked, each customer's settings (BAA on file, lines, filters, cap, keep window) | No |
| Phone system → box | calls (webhooks, polling, uploads, Calls API) | Yes, stays in the box |
| Box → SetMo | per staff member: skill scores (training recommendations) and counts (notices, usage) | No |
| Browser ↔ box | the call page, after SetMo issues a short-lived signed pass; the box checks it and logs every view | Yes, on screen only |

Practice calls, tokens and the Partner API don't change.

## Masking (`src/mask`)

`maskCall(turns, options)` runs, in order:

1. what the call details give (the caller's name, number and email)
2. pattern rules: emails (written or spoken), dates, addresses, phone, card and ID numbers (digits or words), runs after cues like "member ID" or "date of birth"
3. the keep-list: the practice's people, the practice and its doctors are never masked
4. names said in the call: spelled out, after "my name is", after "Mrs."
5. the PII detector (Amazon Comprehend), merged with the above

Each detail becomes a steady label (`[CALLER]`, `[PHONE_1]`, `[DATE_2]`). The key that maps labels back is returned separately and stored encrypted. If the detector fails, masking throws and the call is retried later; nothing is graded unmasked. Weekdays, times, prices and ages stay, because grading needs them.

`maskLeftovers` handles anything the grader reports it can still see. `scrubText` is the last check on the grader's notes. `unmaskTurns`, `unmaskText` and `anonymizeText` cover on-screen viewing and after the keep window.

Note: a masked transcript is still patient data under HIPAA (redaction is not de-identification). Masking keeps what the grading model sees to a minimum. Keeping everything inside the box is what keeps the rest of SetMo out of scope.

## Rules for working on the box

- Tests use made-up calls only. No real transcript ever goes in this repo.
- Logs carry ids, counts and statuses, never call text or values.
- Claude Code (and anyone debugging) looks at counts and statuses in the box, never call content.

## Commands

```
pnpm install
pnpm test        # all tests (made-up calls only)
pnpm typecheck
pnpm synth       # CloudFormation + cdk-nag HIPAA checks (no AWS account needed)
pnpm rubrics:check   # SetMo rubrics copy is current (needs setmo/node_modules)
```
