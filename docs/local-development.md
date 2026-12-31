# Local development

Use the Node and pnpm versions pinned in the repository and a running Docker daemon with Compose. Install with `pnpm install --frozen-lockfile`. Start infrastructure separately from the application.

```sh
pnpm dev:infra
pnpm db:seed
pnpm worker:run
pnpm test:integration
pnpm dev:web
```

The Emulator listens on `127.0.0.1:8080` and its UI on `127.0.0.1:4000`. The web app defaults to port 3000. `pnpm dev` starts shared package watchers and the app. `pnpm dev:worker` watches the Worker. Stop the processes you started and use `pnpm dev:stop` to stop the local Compose project when appropriate.

## Configuration

Precedence from highest to lowest is inherited process environment, optional repository-root `.env`, then committed `config/local.env`. Copying `.env.example` is optional. It contains commented settings so it preserves defaults. The explicitly local entry points validate configuration before the app or data command runs and reject any environment other than `local`. Clear inherited variables that belong to a production context. Production containers and the dedicated test harness have separate entry points.

| Variables                                                            | Use                                                                                                                                                                                        |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JOBSCOUT_ENV`, `GOOGLE_CLOUD_PROJECT`                               | Required. Local defaults are `local` and `demo-job-scout`. Production needs `production` and a project without the demo prefix.                                                            |
| `FIRESTORE_EMULATOR_HOST`                                            | Required in local/test. Forbidden in production. Seed and reset additionally require verified loopback.                                                                                    |
| `JOBSCOUT_PROVIDER_MODE`                                             | Optional outside production, defaults to `offline`. Production defaults to `live_integration`. `live_sources` and `live_integration` are reserved for authorized future integration paths. |
| `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN`, `JOBSCOUT_AI_MAX_TOKENS_PER_RUN` | Positive safe integers, required in `live_integration`.                                                                                                                                    |
| `JOBSCOUT_MOCK_AUTH`                                                 | Optional local/test capability flag; real authentication is planned. Production rejects `true`.                                                                                            |
| `JOBSCOUT_SCREENING_MODEL`                                           | Explicit model ID at the agent boundary; the bootstrap Worker does not invoke the agent.                                                                                                   |
| Provider credentials and `AUTH_*`                                    | Reserved for future server-only integration. API keys, tokens, and OAuth secrets belong in ignored local overrides or future Secret Manager, away from client bundles.                     |

Seed loads only synthetic data and is repeatable for stable IDs. `pnpm db:reset` deletes the configured emulator project's default database after verifying the synthetic ID and endpoint. Run seed again after reset to reseed. Integration tests use `demo-job-scout-test` and reset their own data. Compose persistence is off by default. Set `EMULATOR_PERSIST=true` before starting to import and export the Compose volume on graceful shutdown.

Emulation verifies SDK behavior and local contracts. It does not establish production IAM, composite index requirements, all transaction and size limits, regional availability, latency or Cloud Run scaling. See [Firebase emulator differences](https://firebase.google.com/docs/emulator-suite/connect_firestore#how_the_cloud_firestore_emulator_differs_from_production).

## Offline Jobicy preview

Run from the repository root with the local defaults and installed dependencies.

```sh
pnpm ingest config
pnpm ingest preview --source jobicy
```

Use the same commands with pnpm.cmd in Windows PowerShell when script execution is disabled.
Both commands use the standard local preload and environment precedence described above. The
default target is fixtures. config prints the validated profile, budgets and dated synthetic
policy. Its reference URLs omit queries and fragments. The synthetic policy is generated for
the current invocation and grants access only to the fixture transport.

preview reads two in-memory pages through separate bounded attempts. It prints a JSON line
with admitted attempts, logical requests, returned, validated and rejected item counts, and
the stop reason and outcome. The default fixture exits successfully with two requests and
one validated item. The commands work with the Emulator stopped. Both live provider modes
block preview with zero requests, and config displays the corresponding block reason for a
valid runtime configuration. Use pnpm worker:run for the separate Worker bootstrap.

## Persistent Jobicy fixture commands

Start the fixture Emulator before running the persistent commands.

```sh
pnpm dev:infra
pnpm ingest run
pnpm ingest health
pnpm ingest runs --limit 20
pnpm ingest resume --source jobicy
```

These commands require `offline` mode and the exact fixture address
`127.0.0.1:8080`. Use `demo-job-scout` locally or `demo-job-scout-test` in test
mode. The CLI verifies the environment, project and address before probing the
Emulator or opening an SDK connection. The run uses the synthetic Jobicy feed
from preview and a scripted status response. It saves vacancies, safe counts
and separate collection and status health in the fixture database. Collection
starts at page one and preserves earlier commits and first observations.

The status pass checks retained IDs with never-attempted records first, then
oldest attempt, first-seen time and ID. It sends at most 28 batches of 100
IDs, allows one retry within the shared allowance, and applies at most 25
results in each transaction. Jobicy freshness expires 24 hours after the
accepted provider check time. A missing or invalid result leaves the previous
confirmation as history and records a pending check.

Feed and source time limits include database work. After expiration, an
already received response can still contribute confirmed receipt and returned
count accounting within the remaining work allowance. The run reports
bounded progress. A profile whose retained limit cannot cover the stored
vacancies blocks source requests until the profile or retained set is
reviewed. At the exact limit the worker can still update existing records.

Exit codes are `0` for a complete pass, `2` for bounded, deferred or partial
work, `1` for failure or unknown commit outcome, and `130` or `143` after
SIGINT or SIGTERM. The pass has a seven-minute command deadline. The last five
seconds and 64 reads and 16 writes are reserved for finalization. Overlap is
refused until the eight-minute lease expires. A replacement lease records an
unsettled predecessor as interrupted. Use `health` and `runs` to inspect the
durable outcome after an uncertain result. The history CLI reports whether
another page exists. The repository provides a bounded continuation for
programmatic callers. CLI output omits identifiers, continuations and vacancy
content.

Diagnose a suspension or access block before running `resume`. The command
requires eligible fixture policy, an exclusive lease and no active provider
wait or unresolved receipt. A wait remains in health after its expiry.
Receipt uncertainty survives a lease replacement and can clear only with
exact durable evidence. Health shows when status application is still open or
requires recovery. In recovery, a replacement run checks the fixed retained
set while collection and new admissions stay blocked. A matching list of IDs
alone cannot clear recovery. Existing records need qualifying committed status
evidence from the sweep, and removals require matching retained counts in
source health and control. An uncertain receipt still requires its own
reconciliation before another request.

## Offline screening evaluation

Run the scripted screening evaluator from the repository root with installed
workspace dependencies.

```sh
pnpm eval:screening --cohort held-out
```

The other supported cohorts are `tuning` and `scope`. The source-mode command
reads the fixed synthetic catalog under `fixtures/screening`. It validates
execution inputs and scripts before reading reference labels and adjudication.
The command runs without private dotenv files, Firestore, network access, or a
live model. It prints one bounded aggregate report. Exit `0` means the report is
complete, `2` means the report is incomplete, and `1` means startup or report
emission failed. SIGINT and SIGTERM use exits `130` and `143`.

The held-out cohort contains 60 reference decisions. Scripted results verify
offline screening and evaluation behavior. Real-model quality and provider
qualification require separate evaluation. The Worker container smoke test
exercises the existing compiled `dist/main.js` entry. Use the source-mode
command above to exercise the evaluator.

### V3 compact screening characterization

Run the compact contract with the fixed development examples and controlled responders.

```sh
pnpm exec vitest run --project unit packages/core/src/screening/decision-v3.test.ts packages/agent/src/screening-v3.test.ts apps/worker/src/screening/evaluation-v3.test.ts
```

`executeScreeningEvaluationV3` in the Worker evaluation module takes synthetic input,
scripted groups and an injected clock. It exercises a disposable stock ADK runner through
the first model capture. Each singleton or ordered pair shares one compact profile and
one non-streaming request. The controlled responder receives the checked canonical ADK
capture and strict Groq request body as UTF-8 strings. The request identity binds their
digests and the ordered admitted bases. The tests verify 48 KiB capture and 64 KiB body
limits, including shared encoding of the instruction and user data. The decoder applies a
64 KiB model-text limit. Core bounds quoted evidence at 256 bytes per span and the accepted
decision at 10 KiB.

Response order can differ from request order. Each known local ID resolves inside its exact
admitted basis. A uniquely attributable invalid or omitted member can leave its sibling
accepted. Duplicate keys, duplicate or foreign IDs, and missing IDs on returned members
make the envelope unsafe. Acceptance requires a checked terminal event and native iterator
termination within the cleanup deadline. Score the trace with `scoreScreeningEvaluationV3`
and independent labels and adjudication after execution. The scorer keeps first-attempt
observations and counts completion, item shape, grounded acceptance and semantic support.

Critical-fact scoring audits the first attempt, final decision and supplied attempt history.
Unsupported claims and unavailable evidence are counted separately from independently
adjudicated inventions. Unavailable evidence can make the critical-inventions gate
inconclusive. Core checks standalone language, work permission, authorization and arrangement conditions
before accepting evidence cited for a professional conflict. Mixed or indirect source
wording remains part of independent semantic review and later B2 evaluation.

This verification uses synthetic data and runs with the Emulator stopped. The commands in
the previous section exercise the historical scripted cohorts. The durable commands below
support both the historical B1 path and v3 grouped execution. B2 owns real-provider
qualification and the peer and position comparisons.

### Durable synthetic evaluation

The durable evaluator uses a fixed synthetic catalog and an isolated Firestore
Emulator with project `demo-job-scout-eval` and host `127.0.0.1:8082`. Set
`JOBSCOUT_ENV=test`, `JOBSCOUT_PROVIDER_MODE=offline`,
`GOOGLE_CLOUD_PROJECT=demo-job-scout-eval`, and
`FIRESTORE_EMULATOR_HOST=127.0.0.1:8082`. Set `METADATA_SERVER_DETECTION=none` for
the SDK. Start the local Emulator image with a disposable writable layer, a
loopback-only Firestore port, and a separately published loopback Hub port.
The evaluator uses Docker's default local context to verify the container image, process ID, container ID, project,
port bindings, Hub inventory, and Emulator response before opening Firestore.

```sh
pnpm screening:evaluate --target evaluation --manifest /private/evaluation.json
node apps/worker/dist/screening/durable-evaluation-cli.js --target evaluation --manifest /private/evaluation.json
```

The private JSON file contains these fields.

| Field         | Contents                                                                                                                                                                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`     | `target` set to `evaluation`, a `logicalCommandId`, a `commandLimit` containing request, input, completion, and combined token limits, and a `manifest` containing the dataset UUID, campaign ID, input digest, label-manifest digest, and exact Groq model profile. |
| `capability`  | A dated `controlled_offline` evaluation permit for the same dataset, campaign, and profile, with `freeOnly`, scope ID, ledger generation, and UTC millisecond validity bounds.                                                                                       |
| `store`       | The verified Docker PID as a string, the full container ID as `volumeId`, the published `hubPort`, and optionally `continuity` set to `current`, `reset`, or `restored`. Declare known storage loss with the corresponding value.                                    |
| `transport`   | The controlled loopback HTTPS listener's port and its synthetic CA certificate.                                                                                                                                                                                      |
| `catalogRoot` | Optional checkout directory for the fixed `fixtures/screening` catalog.                                                                                                                                                                                              |

Use the trusted synthetic harness to enroll the exact scope with
`createScreeningRepository(...).recoverAllowance(...)` and separately verified
remaining meter balances, active windows, generation, and cooldown. Keep the
manifest outside Git and supply the matching fixed fixture digests. Offline
execution uses the configured loopback HTTPS listener and an empty provider and
cloud credential environment. Execution reads the fixed inputs and synthetic
profile. Separate scoring consumes the durable trace, frozen labels, and
adjudication.

An ordinary Worker restart against the intact registered Emulator reuses the
same accepted results, allowance, and logical command deadline. The fixed fence
lasts 480 seconds and the command lasts up to 420 seconds, including finalization.
An acquisition holds the remaining storage allowance for its fence. A confirmed
close returns the unused portion after reserving the cost of acquisition and
close. Commands created before durable storage accounting need a fresh logical
command ID because their unused storage credits cannot be established.
Each case can use up to two authorized starts in a logical command and four
across the same case identity. Retry pacing and cooldown persist across runs.
After a started opportunity closes, a later command waits at least 60 seconds
and respects any longer cooldown or window deferral.

Keep the registered Emulator running for ordinary continuation. A known reset,
import, replacement, or invalid ledger closes dispatch. Establish independently
verified remaining allowance with a new ledger generation before resuming.
An affected campaign reports any missing results as incomplete. The evaluation
CLI accepts only the evaluation target and refuses reset arguments.

The command emits aggregate outcomes, observed and possible starts, and known
and conservative charges. Exit `0` means all cases have accepted decisions,
`2` means the campaign is incomplete, and `1` means the command was refused.

#### Version 3 grouped evaluation

The unversioned manifest continues to use the B1 command, held-out catalog and report.
For grouped offline execution, add `schemaVersion: 3`, `cohort: "held-out"` or
`"tuning"`, and `groupSize: 1` or `2` inside `command.manifest`. Use the selected
cohort's full pinned input and label digests. Held-out always uses all 60 cases in
catalog order. Tuning may supply `orderedCaseIds` with unique IDs from the fixed
tuning catalog. The exact ordered selection and group size are part of the approval.

For the B2 anchor catalog, use `cohort: "tuning"` and the full pinned digests
of `tuning.b2-anchors-v1.inputs.json` and `tuning.b2-anchors-v1.labels.json` in
`fixtures/screening`. Set `orderedCaseIds` to one or two distinct IDs from
`tune-b2-a`, `tune-b2-b`, and `tune-b2-c` in the desired order. Set
`groupSize` to the selection length. The input digest is
`55acc3518095fa482de7333ee2c1ce97851e40aa1a90204f38179a52e788858f` and the label digest is
`c3aaa4240aa2c43c4b4d239bf2ec5a30a55ec390cf795388f61091eb34ecfd16`.
The historical tuning catalog keeps its original digests and selection rules.

Add `schemaVersion: 3` and `campaignDigest` to the controlled permit. Compute that
digest with the repository's canonical `hashIngestionJson` over the ordered array
`["b1-controlled-evaluation-v1", manifest, "early-m3-screening-v3.2"]`. Here `manifest`
means the value of `command.manifest`. Use the same enrolled scope and generation
as the permit.

Run either command shown above against the same controlled v3 manifest. Run
`pnpm build` first for the emitted entry. The v3 CLI adds the schema version,
physical completion counts and independently reported reservation, exact usage,
lower bounds, effective debit and uncertain liability. It keeps the same exit codes
and emits only aggregate data. The API trace identifies each physical attempt once
and records actual participant positions, per-case results and the exact generating
receipt. A later command can reuse accepted results from the intact store while
processing eligible unresolved cases in a different composition. The original slot
and attempt remain the proof for each accepted result.

The execution path reads the fixed synthetic profile and cohort inputs. Use
`scoreDurableScreeningEvaluationV3` separately with the API trace, the complete
pinned cohort labels and adjudication bound to the campaign, case, basis, attempt
and participant position. For B2 anchors, supply all three rows from
`tuning.b2-anchors-v1.labels.json` to the scorer, even for a singleton or pair.
Synthetic scoring establishes no real-provider qualification.
The controlled integration suites use disposable emulators and HTTPS listeners.
If the owner-managed evaluation Emulator occupies port 8082, use the existing
hosted integration job for evaluation-role cases and keep the registered local
process and data intact.

The separately authorized B2 run can use the same command with
`JOBSCOUT_ENV=local`, `JOBSCOUT_PROVIDER_MODE=live_integration`, positive
runtime AI budgets and the owner's separate local approval. The live execution
manifest contains `command`, `store` and optional `catalogRoot`. The CLI
reads the approval from `~/.jobscout/groq-evaluation-approval.json` in the
operating-system account's home directory. Keep this file and its directory
under the owner's control and outside Git. The CLI rereads the file before
credential access and dispatch. A change detected at revalidation blocks
further dispatch by that run.

The approval contains `command` with the exact `target`, `manifest` and
`commandLimit` from the execution manifest, the same `store` and optional
`catalogRoot`, and the separately established `capability`. It applies to
successive logical command IDs within that exact scope and validity period.
The capability records `role` (`evaluation`), `mode` (`live_integration`),
the dataset, campaign, model profile, exact Groq origin and path, owner approval
reference, issuance and validity dates in UTC milliseconds, and the independent
free-only, exclusive scope and metering evidence references. The capability also identifies the scope, ledger generation, clock and input token policy, meter IDs, units, validity intervals and safety margins, and the credential reference and approved fingerprint. Verified provider meters carry independently supported headroom and windows. A local authorization is available only with an approved prospective v3 live permit and carries a stable owner authorization identity and immutable ceilings for its complete local meter set. It may coexist with verified provider meters and can be used until its original expiry or exhaustion. Enroll or recover through the existing verified operation. Keep remaining local authorization distinct from provider capacity and preserve original grant authority, liabilities and cooldown. Never infer provider reset credit.

The CLI reads the credential after reservation and checks it against the approved fingerprint. The byte ceiling, input reservation, generation cap and allowance basis are distinct. An explicitly approved conservative input estimate with documented headroom may be used with verified provider headroom or a finite local authorization. Reserve the full counted generation cap, including reasoning, and reconcile actual usage separately.

In the v3 live permit, set `tokenPolicy` to `prompt_plus_counted_generation`
for a verified input bound or `estimated_prompt_plus_counted_generation` for
a conservative estimate. Both reserve `profile.maxInputTokens` and the full
configured generation cap. On each local meter, set `localAuthorizationId`
to the same explicit owner-assigned grant ID and `localAuthorizationCeiling`
to that meter's positive immutable ceiling. Use the same ID, ceiling, unit and
original UTC interval in the permit and the allowance. Keep request and token
meter coverage and include applicable provider meters. A recovery proposal for
the same grant carries its original local meter set and conservatively verified
remaining balances. Verify any prior or possible debits through the existing
`recoverAllowance` callback before recovering a lost ledger.

## Controlled-offline Early M3 singleton ranking

Run the durable CLI with a private `ranking-v1` manifest in the offline evaluation environment described above.

```sh
pnpm screening:evaluate --target evaluation --manifest /absolute/private/ranking-manifest.json
```

Use the isolated `demo-job-scout-eval` Emulator on `127.0.0.1:8082` and a controlled loopback HTTPS fixture with a test CA. The manifest contains the command, offline capability, disposable store identity, catalog root and TLS port/CA. The root supplies `fixtures/screening/profile.json` and `fixtures/screening/ranking-v1.inputs.json`. Use a validated synthetic profile, the `synthetic` cohort, unique case IDs and normalized synthetic vacancies. Bind the manifest to the exact profile and input catalog digests, the ranking pins and `openai/gpt-oss-120b` with a 1,200-token generation reservation. Enroll the synthetic allowance in the verified store before execution. The integration fixture supplies an executable example of these inputs. [Ranking fixture](../apps/worker/src/screening/test-fixtures/ranking/evaluation.ts) · [Approved GPT-OSS byte example](https://github.com/strakhovdenya/job-scout/blob/503f854f9a4a0c973a2c949d61784eb7b25b65cd/docs/m3-early-ranking-technical-plan.md#321-normative-synthetic-byte-example)

The runner admits one vacancy per request and checks the stock ADK capture before authorizing a POST to the TLS fixture. It stores one immutable, index-exempt input per analysis, settles the exact attempt and reuses a compatible accepted result without another POST. The CLI reports aggregate counts and usage. Independent scoring consumes registered references and adjudication in a separate process. The controlled-offline ranking branch has no live or held-out dispatch authority.

For controlled-offline admission, the input token floor is the greater of the POST byte length and the UTF-8 bytes of the instruction, user text and full response-format object plus 512 bytes for tool-free Harmony framing. This applies the framing allowance to prompt material and avoids charging it again on top of HTTP JSON escaping and request settings. The documented tool-free envelope, including system metadata, roles, delimiters and assistant prefix, fits within that allowance. One UTF-8 byte per token upper-bounds byte-level BPE before merges. The runner reserves the full authorized input cap, plus 1,200 counted generation tokens, and reconciles usage separately. A live provider's private template or account metering requires separate evidence. [OpenAI Harmony format](https://developers.openai.com/cookbook/articles/openai-harmony) · [Byte-pair encoding](https://github.com/openai/tiktoken/blob/main/README.md#what-is-bpe-anyway)

If the owner-managed B2 Emulator occupies port 8082, use the existing hosted integration job for evaluation-role cases. The disposable test role on port 8080 covers repository-level ranking checks.

### Gemini Decision 2 Variant B

The same command accepts a private `ranking-gemini-decisions-v1` manifest in a
controlled-offline evaluation environment. Supply a disposable evaluation store,
a test CA and loopback TLS listener, and the synthetic catalog files
`fixtures/screening/profile.json` and
`fixtures/screening/ranking-gemini-decisions-v1.inputs.json`. Bind the exact catalog
and profile digests, revision 8 pins, Gemini Decisions model and endpoint, and
the capability's synthetic project, scope and ledger generation. Enroll the
verified synthetic allowance through `recoverAllowance` before invoking the CLI.
The evaluation fixture builds these inputs and the integration test invokes both
the source and emitted CLI. [Campaign fixture](../apps/worker/src/screening/test-fixtures/ranking-decisions/campaign.ts) ·
[Integration test](../apps/worker/src/screening/ranking-decisions.integration.test.ts)

The adapter connects only to the loopback listener. It sends one exact JSON POST
per confirmed permit using the test credential. Each reservation counts the POST
bytes plus 762 input units and zero generation units. The journal stores one
canonical input with sentence offsets and checks the request witness on readback.
An accepted compatible result reuses the saved rank with zero new requests. The
CLI prints aggregate execution counts and usage. Independent scoring takes the
trace, registered reference cases and attempt-bound reviews separately.

Use the existing hosted integration job for evaluation-role tests while the
owner-managed B2 service occupies port 8082. Run the repository cases against the
disposable fixture Emulator on port 8080.

```sh
pnpm exec vitest run --project integration packages/firestore/src/screening/ranking-decisions.integration.test.ts
```

The controlled entry is limited to synthetic inputs and offline transport. Formal
qualification and real-use activation require their separate approvals.

### Offline source-bound ranking

Issue #47 exposes `runSourceRanking(command, effects)` as a finite Worker invocation.
Use the isolated `fixtures` screening repository and the `demo-job-scout-test` Emulator
on `127.0.0.1:8080`. Supply a validated synthetic profile, the dataset and logical
command IDs, item and storage limits, a monotonic deadline, and a controlled Gemini
capability with a loopback HTTPS transport. The integration fixture shows how to
admit vacancies through ingestion, record applied fixture authority, and enroll a
synthetic allowance. [Executable fixture](../apps/worker/src/screening/test-fixtures/source-ranking/emulator.ts)

Use the returned selection continuation and remaining storage allowance to resume a
bounded slice. Pass
`maintenance.continuation` and `maintenance.authorityContinuation` as
`cleanupContinuation` and `authorityCleanupContinuation` when maintenance is
incomplete. Reusing the logical command ID preserves its time and request bounds.
For attributable 429 responses, resume in a later logical command after the
verified cooldown and recheck source authority and allowance.

Ranked rows carry their priority and reuse flag. Displayable unranked rows carry an
operational reason and may include `nextEligibleAtMs`. Holds and unavailable members
are counted without exposing their identifiers. An omission leaves work to revisit.
An unresolved operation retains possible debit. A subsequent command must establish
storage and source authority before dispatch or rank visibility.

### Offline private Markdown report

The Worker report boundary accepts the bounded durable Jobicy fixture inventory.
It reads compatible accepted results through the existing repository. Its
snapshot includes low-priority and unranked entries, with the full available
normalized description and independent advisory observations. An incomplete
inventory withholds the snapshot. Held and unavailable entries contribute counts.

The publisher requires an absolute, canonical, owner-approved directory outside
the repository, build artifacts, CI storage and sync folders. On POSIX, the
directory must be owner-only (`0700`), with files staged at `0600`. On Windows
the root verifier must independently confirm owner-only ACLs and reject
reparse points along the path. On either platform the verifier must establish
that ancestors cannot redirect the managed path. Use a disposable private
directory with synthetic data for offline tests.

Callers supply the session ID, its original UTC creation time, an injected
clock and independent report count and byte limits. Report age defaults to
72 elapsed hours from creation and can be shortened by policy. The final
authority check must repeat the bounded source-generation read and supply
verified cleanup and any earlier deletion or owner purge as affected report
session IDs. Ordinary later Jobicy closure or aging out of the source view
preserves a permitted historical snapshot until its report deletion deadline.
The projection supplies UTF-8 byte length for admission measurement.

Publication uses an exclusive private stage, an atomic same-directory
no-replace link, and exact digest readback. An abrupt process exit can leave
the publication lock and stage. A stranded lock withholds further writes.
Offline recovery requires the owner to establish that no publisher is running
before clearing the lock. Preserve the original session ID, timestamp and
projected bytes for an exact retry. If the stage and final file survived as
the only two links to the same private file, the retry verifies current
authority and exact content before removing the stage and acknowledging the
existing report. Treat unrecognized files, unsafe paths and uncertain cleanup
as withheld outcomes.

Task M exposes the offline report library. The [manual foreground entry](#manual-foreground-jobicy-session)
binds it to durable session identity, root and deletion-policy verification,
and measured admission and finalization reserves.

## Verification and troubleshooting

```sh
curl -fsS http://localhost:3000/api/health
docker build -f apps/web/Dockerfile -t job-scout-web:local .
docker build -f apps/worker/Dockerfile -t job-scout-worker:local .
docker compose build firestore-emulator
sh scripts/smoke-worker.sh
```

The Worker smoke test uses a new emulator container on an internal Docker network with no published ports. It runs the compiled image with an offline synthetic test project and removes the test resources it started. The shell script can run from Git Bash on Windows with Docker CLI access. Local commands, integration tests and the Worker smoke test set `METADATA_SERVER_DETECTION=none` to disable Google SDK metadata probing in their respective processes. CI also checks the compiled Web image with `/api/health` and confirms that a production Worker rejects an emulator setting.

For startup failures, inspect `docker compose ps` and `docker compose logs firestore-emulator`; first build downloads emulator binaries. If a port is occupied, identify its owner before stopping anything. For invalid runtime configuration, read the listed fields and check the shell and root `.env`. If the Worker cannot connect, confirm the target host and emulator health. A refused reset or seed means the required local target has not been verified.

## Manual foreground Jobicy session

Run the foreground entry from the repository root with Node and pnpm from the
workspace pins. The default uses invented Jobicy responses, an offline provider
mode and a disposable Firestore Emulator. Set `JOBSCOUT_ENV=test`,
`JOBSCOUT_PROVIDER_MODE=offline`, `GOOGLE_CLOUD_PROJECT=demo-job-scout-test`, and
`FIRESTORE_EMULATOR_HOST=127.0.0.1:8080`. Verify port 8080 and Hub port 4400 and
confirm the Emulator project and loopback bindings before starting a disposable
instance. Leave the evaluation target on port 8082 under its owner's control.

```powershell
pnpm foreground --profile '<absolute-private-profile.json>' --report-root '<absolute-private-report-root>' --collection-only
```

Use the existing candidate profile JSON contract with synthetic contents for
development. Put the profile under an owner-private directory and the output
under a separate, owner-private directory outside the repository, build, CI and
sync roots. The output directory is reserved for managed reports and staging.
Directories use `0700` and files use `0600` on POSIX. On Windows give the owner
an exclusive effective ACL on managed directories and files. Remove grants to
other identities, including inherited grants, before use. Verify that every
ancestor resolves to its canonical local path without junctions or other reparse
points. Use the same volume for staging and publication. Rehearse on a disposable
root with synthetic data before using the intended owner directories.

The foreground ceiling is 30 minutes. Internal screening commands have a
420-second ceiling, a fixed 480-second ownership fence and a protected
five-second close. The default finalization reserve is 30 seconds. Set the
operating reserve at or above the measured cleanup, write and exact readback
bound. The admitted retained and report-entry caps are independently bounded at
300 records, and the foreground Markdown byte ceiling is 4 MiB. Reports expire
after 72 elapsed hours or earlier required removal. Source availability and
retention determine the entries in a current report. Every available,
policy-permitted entry remains copyable, including low-ranked and unranked entries.

The command emits a safe JSON outcome and aggregate counts. `complete` and
`deferred` distinguish completed or safely parked work. `refused` means
admission failed. `withheld` means final authority, cleanup, lineage or output
could not be confirmed. `close_uncertain` stops continuation after unconfirmed
screening close. `interrupted` retains committed work and conservative charges.
Completed and deferred runs exit 0. Refusal, withholding and uncertain close
exit 1. SIGINT exits 130 and SIGTERM exits 143 after the close attempt.
Use the same `--session-id` with the same configuration to reconcile an exact
snapshot or resume current durable progress. Pass `--auto-session-id` to
generate a fresh UUID session per local run without editing static `sessionId`
fields in local configuration; omitting the flag preserves strict static
`sessionId` matching against `owner-approval.json`. Keep the report root and
store in place. A reset, older checkpoint or unverifiable allowance provides no
credit.

Private Markdown reports list `APPLY` and `MAYBE` entries together in a single
`APPLY & MAYBE` summary table and section ordered by descending unrounded
`Score` (with deterministic `source` and `recordId` tie-breaks) while keeping
each entry's `APPLY` or `MAYBE` badge, a separate `Unranked` section, and a
collapsible `SKIP` block. When `rotateOldest: true` is passed to the report
publisher at `screeningLimits.reportMaxCount` (8), it verifies the complete
managed inventory before deleting only the oldest managed report and publishing
the new report atomically. Corrupt or unexpected files, or failed deletion, still
fail closed with `cleanup`; omitting `rotateOldest` preserves the default
`capacity` refusal.

### Unified screening limits and CLI diagnostics

All screening and foreground limits derive from the frozen `screeningLimits`
contract exported by `@job-scout/core` (`packages/core/src/screening/limits.ts`):

| Field                   | Value                                            | Role                                                          |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| `commandMs`             | `2_400_000` (40 min)                             | Maximum screening/foreground command duration                 |
| `ownershipMs`           | `2_460_000` (41 min)                             | Exclusive ownership lease fence (`ownershipMs > commandMs`)   |
| `finalizationMs`        | `30_000` (30 s)                                  | Minimum finalization reserve (`commandMs > finalizationMs`)   |
| `commandCloseReserveMs` | `5_000` (5 s)                                    | Protected close reserve before command cutoff                 |
| `storageBudget`         | `reads: 120_000, writes: 30_000, deletes: 3_000` | Cumulative Firestore operation budget per command             |
| `finalStorageReserve`   | `reads: 128, writes: 16`                         | Reserved finalization storage slice inside `storageBudget`    |
| `reportMaxCount`        | `8`                                              | Maximum retained private Markdown reports                     |
| `maxRecords`            | `300`                                            | Maximum retained vacancies and report entries                 |
| `maxReportBytes`        | `4 * 1024 ** 2` (4 MiB)                          | Maximum private Markdown report size                          |
| `maxRequests`           | `300`                                            | Maximum AI requests per session                               |
| `maxCommandCount`       | `301`                                            | Maximum screening commands per session (`>= maxRequests + 1`) |

When `manual-foreground/cli.ts` finishes with `outcome !== 'complete'`, it
includes a non-sensitive `diagnostics` object in JSON stdout and prints a
concise summary (`outcome=... reasonCode=...` plus any present numeric counters)
to stderr. Diagnostics never emit API keys, credentials, profile paths, raw
prompts, or vacancy text.

| `reasonCode`                | Meaning                                                                           |
| --------------------------- | --------------------------------------------------------------------------------- |
| `ledger_mismatch`           | Owner ledger and `screeningQuota` disagree, or recovery/checkpoint check failed.  |
| `storage_budget_exhausted`  | Cumulative Firestore operation budget was exhausted before completion.            |
| `command_deadline_exceeded` | Elapsed time reached the command or finalization deadline window.                 |
| `quota_cooldown`            | Work remained unranked within the active command budget (cooldown or deferral).   |
| `unsafe_input`              | Unsafe environment, mode, target, directory/profile path, or missing owner proof. |
| `report_capacity_exceeded`  | Projected or admitted private report exceeded the configured byte ceiling.        |
| `cleanup_unverified`        | Cleanup, reconciliation, snapshot write, publication, or close was not confirmed. |
| `invalid_config`            | Invalid session/dataset UUID, limit schema, timestamps, or source settings.       |

Optional numeric context fields on `diagnostics` are `ledgerRemaining`,
`quotaRemaining`, `storageUsed`, `storageLimit`, `elapsedMs`, and `deadlineMs`.

### Dedicated target for one owner-authorized first test

Actual operation requires separate owner authorization and current practical
evidence. The approved pinned Gemini Decision 2 Variant B route can be tested
once before formal Q or the three later source-coverage measurements. Treat the
report's rankings as advisory and formally unqualified. Confirm Jobicy permission
for collection, status, storage, private display and AI transfer. Verify that the
exact Gemini project, model and endpoint enforce Free access with billing disabled.
Confirm applicable data processing, retention and transfer terms for the intended
use, exclusive spend authority and intact quota lineage with conservative input
headroom. The first-test configuration requires explicit activation on the command.

The opt-in persistent service uses project `demo-job-scout-first-test` and
loopback ports 8083 and 4403. Verify both ports are available and the local Emulator
image identity matches the reviewed image before startup. Start only the
`firestore-first-test` service with `docker compose --profile owner-first-test up
--detach --wait firestore-first-test`. The default fixture service stays separate.
Before a continuity rehearsal, verify the container identity, loopback bindings,
project, Hub response and the dedicated volume. Use a clean `docker compose stop
-t 60 firestore-first-test` and `docker compose start firestore-first-test` to
export and import the same volume. Confirm the current dataset and remaining
allowance after restart. Generic reset and seed commands refuse this role.
Firebase writes atomically into the volume's `checkpoint` child directory. The
metadata alias at the volume root points to the completed export in that directory.

Store the private JSON configuration and evidence files in an owner-only
directory. The configuration supplies the session and dataset UUIDs, container
ID, private profile and report paths, bounded limits, Jobicy source policy and
the practical verification reference. In `activation`, supply the local evidence
filenames `ownerApproval`, `sourcePermission`, `providerTerms`, `dataHandling`,
and `quotaContinuity`. Bind each record to the same purpose, dataset, project,
paths, volume, Hub and validity interval. The approval further binds the session,
provider route, credential reference and credential digest. The allowance
evidence supplies the applicable windows or finite local authorization and the
UTF-8 byte estimate with framing headroom. The practical verification refers to
the tested revision, maximum report, measured reserve, restart results and
Windows root and publication rehearsal. Keep all evidence, local markers,
credentials, checkpoints and reports outside Git.

```powershell
pnpm foreground --owner-config '<absolute-private-first-test.json>' --activate-first-test
```

The credential reference is `env:JOBSCOUT_FIRST_TEST_API_KEY`. Supply the value
privately only in a separately authorized owner run. Credential access follows a
durable reservation. An opening enrollment leaves a private ledger binding marker
next to the profile. Preserve it together with the intact dedicated store. If
quota or store continuity is lost, obtain independent evidence of the remaining
allowance and reconcile under the guarded recovery operation before any further
dispatch. A missing marker, lost ledger or guessed reset grants no additional
authority. Review every available permitted entry manually and copy chosen entries
to JobFlow.

## Production Cloud Run Job worker configuration

The local `pnpm foreground` workflow above remains completely unchanged. For the
stateless Cloud Run Job container (`apps/worker/Dockerfile` -> `node dist/main.js`),
configuration lives in environment variables and Firestore (`workerConfig/active`)
rather than local disk files:

| Environment variable               | Required                 | Default / bounds                        | Notes                                                                                  |
| ---------------------------------- | ------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `JOBSCOUT_ENV`                     | Yes                      | `production`                            | Rejects `FIRESTORE_EMULATOR_HOST`, `demo-` project IDs, and `JOBSCOUT_MOCK_AUTH=true`. |
| `JOBSCOUT_PROVIDER_MODE`           | Yes                      | `live_integration`                      | `offline` keeps bootstrap-only (`processedVacancies: 0`, exit `0`).                    |
| `GOOGLE_CLOUD_PROJECT`             | Yes                      | non-`demo-` project ID                  | Target Google Cloud project and direct-rank namespace.                                 |
| `JOBSCOUT_AI_MAX_REQUESTS_PER_RUN` | Yes (`live_integration`) | positive integer                        | Per-run request ceiling passed to ADR-008 direct ranking.                              |
| `JOBSCOUT_AI_MAX_TOKENS_PER_RUN`   | Yes (`live_integration`) | positive integer                        | Per-run token ceiling validated at startup.                                            |
| `GEMINI_API_KEY`                   | Yes (`live_integration`) | non-blank secret                        | Injected via Secret Manager; never logged or written to Firestore.                     |
| `JOBSCOUT_WORKER_CONFIG_DOC`       | No                       | `active` (`^[a-z0-9][a-z0-9_-]{0,63}$`) | Single-segment Firestore document ID under `workerConfig/`.                            |
| `JOBSCOUT_WORKER_DEADLINE_MS`      | No                       | `2400000` (`60000..3300000`)            | Bounded total job deadline in milliseconds.                                            |

Optional ADR-008 screening tuning variables (`JOBSCOUT_SCREENING_MAX_CONCURRENCY`,
`JOBSCOUT_SCREENING_RPM`, `JOBSCOUT_SCREENING_TPM`, `JOBSCOUT_SCREENING_ATTEMPT_TIMEOUT_MS`,
`JOBSCOUT_SCREENING_MAX_COOLDOWN_WAIT_MS`, `JOBSCOUT_SCREENING_WORK_UNAVAILABLE_RETRIES`,
`JOBSCOUT_TRACE`) continue to be validated by `loadScreeningRuntimeSettings`.

Run telemetry is stored under `workerRuns/<runId>` and emitted as structured JSON to
`stdout` without secrets, raw prompts, vacancy descriptions, or candidate profile text.
On `SIGTERM`, the worker aborts the active `AbortController` with `143`, releases
`screeningJobLocks`, terminates Firestore, and exits with status `143`.

### Optional Greenhouse source in `workerConfig/active`

Production runs can enable the curated Greenhouse source by adding an optional
`sources.greenhouse` entry inside Firestore `workerConfig/active` (kept outside Git;
never commit real company board lists):

- `settings.source`: `'greenhouse'`
- `settings.hostname`: `'boards-api.greenhouse.io'`
- `settings.feedEndpoint`: `'https://boards-api.greenhouse.io/v1/boards'`
- `settings.filters.boards`: `1..100` unique lowercase tokens matching `^[a-z0-9][a-z0-9_-]{0,63}$` (for example, synthetic `["acmecloud"]` in local/test configs)
- `settings.filters.departmentIncludeKeywords` (optional): up to `32` token-boundary-matched keywords; missing or empty `departments` arrays pass (fail-open)
- `settings.filters.departmentExcludeKeywords` (optional): up to `32` token-boundary-matched keywords excluding matching departments before detail fetches
- `settings.filters.locationIncludeKeywords` (optional): up to `64` token-boundary-matched keywords (supports multi-location strings such as `"Barcelona; Berlin, Germany"`); missing or blank locations pass (fail-open)
- `settings.filters.titleIncludeKeywords` (optional): up to `64` token-boundary-matched keywords requiring at least one match in the job title before detail fetches (no-op when omitted or empty)
- `settings.filters.titleExcludeKeywords` (optional): up to `100` token-boundary-matched keywords excluding matching titles before detail fetches
- `settings.budgets`: bounded per-run caps (`maxPages <= 100`, `maxRecords <= 2_500`, `maxRetries: 1`, `minRequestSpacingMs >= 1_000`, `maxStatusAttempts: 0`, optional `maxDetailFetches <= 500`, defaulting to `300`)
- `prefilter` (optional top-level on `workerConfig/active`): cross-source pre-ranking filter (`titleIncludeKeywords`, `titleExcludeKeywords`, fail-open `locationIncludeKeywords`) applied after deduplication and before AI ranking across all sources, and inherited as a deduplicated union into Greenhouse's effective index filters before detail fetches; excluded count is recorded in `workerRuns.prefilteredCount`
- `policy`: non-expired `SourcePolicy` with `retention: 'greenhouse_curated'`, `export: 'blocked'`, and `ai: 'blocked'`

Greenhouse uses a dedicated two-step strategy: it fetches the lightweight department index `GET /v1/boards/<token>/departments`, flattens and deduplicates multi-department jobs while merging real department names (treating `id: null`, blank names, and `"No Department"` as fail-open), applies `greenhouse-filter.ts`, and fetches `GET /v1/boards/<token>/jobs/<numericId>` only for surviving jobs lacking inline `content` up to `maxDetailFetches`, isolating single-job `404`/`5xx`/timeout/invalid-JSON failures without creating per-job Firestore attempt journal writes.

Offline unit tests for the Greenhouse adapter, prefilter, and deduplication run with no network or emulator:

```sh
pnpm exec vitest run --project unit apps/worker/src/ingestion/sources/greenhouse-feed.test.ts apps/worker/src/production-pipeline.test.ts apps/worker/src/screening/prefilter.test.ts apps/worker/src/screening/deduplication.test.ts
```
