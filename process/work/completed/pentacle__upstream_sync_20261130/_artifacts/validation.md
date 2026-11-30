# November 30 integration evidence

Fork preimage: `0578f30661f16a9727f44d3617ffe6f503ddc20e`.
Official input: `318f05bb8f795ac2b3cb1e687e66403fc7d071d9`, including the
initial integration through `281efe7d473ccc892cb0ca828e09e495adb2ca06`.
Independent spec QA accepted `478a5cf1` after requiring supported contract,
browser and hosted validation explicitly.

Merge `d3ad36ff` combines both histories. Eighteen conflicts were resolved by
combining fork credential behavior with upstream assembly, protocol metadata,
web model authorization, delivery handoff tracking and test changes. The scoped
stream and mobile-summary grouping keys are both retained. The dependency lock
retains the fork's security boundaries and desktop compatibility dependencies.
The regenerated merged lock resolves Electron 44.11.6 and electron-builder
26.18.0 (fork base: 44.9.3 and 26.15.3); these are fork compatibility resolutions,
not official dependencies, because current upstream removed them. The lock also
includes the new upstream runtime packages.

## Repairs and negative controls

- Desktop build resource URLs remain file-relative after the web builder starts
  producing root-relative URLs. The test resolves actual file URLs and verifies
  every script/stylesheet remains inside the desktop build directory.
- Independent boundary QA rejected the omitted native lane authorization hook.
  A real-main IPC regression reproduced `Lane show unauthorized` before the
  repair. `fc1901b4` wires `desktopPolicy.trusted(sender)` and proves legitimate
  reads plus rejection of foreign, subframe and destroyed senders.
- Root Node execution initially passed 263 of 264 files; parity identified two
  absent native methods. `f50f6fc7` adds only the named lane/read-receipt methods.
  The renewed full gate passes all 264 files with no cleanup or runner errors.
- New upstream contract clients assumed anonymous loopback admission. The first
  hosted contract run failed 16 cases at authentication. `da6da4fe` provisions a
  private disposable operator registry/token and authenticates each connection
  with its own nonce. All 20 contract cases then pass locally and on hosted Linux.
- Browser controls now authenticate their own seat hello; anonymous native
  clients must be denied. The two reproduced browser scenarios pass after repair.
  The obsolete full browser run was deliberately cancelled, with its receipt
  retained, rather than allowing repeated known fixture timeouts.
- Hosted unit collection exposed a new HostTmux fake without private token
  staging. `87e2d5bb` adds in-memory staging; its 84 interrupted-spawn/settle tests
  pass without relaxing the production credential requirement.
- Official `ajv` 8.17.1 introduces GHSA-2g4f-4pwh-qvx6. Pin the first patched
  compatible version 8.18.0. Model library/API tests pass (33); production audit
  returns zero. The six pre-existing moderate packaging findings remain.

## Completed local checks and input bounds

- Supported Python 3.13 / Node 22 gate preparation succeeds for CLI/shared/Node
  and browser targets. macOS `v2-merge` preparation is explicitly unavailable:
  the required 127.0.0.2 alias is absent. No host network or launchd change made.
- Independent prerequisite review accepts the split hosted Linux
  contract/full-unit-shards/smoke equivalent, plus structure and coverage checks.
  No preflight flag is forged or bypassed.
- Full CLI: 9,542 passed, 13 skipped for unconfigured optional memory repository.
  Shared: 417 passed. Inputs are merged `d3ad36ff`; later changes do not alter
  their relevant production sources. Independent credential sets: 2,541 CLI,
  149 daemon and 45 Node tests passed. Repaired native/preload set: 42 passed.
- Conflict-related daemon/launch tests: 97 passed. Mic HTTP security: 46 passed
  with the existing Python 3.14 environment (the prepared service-only 3.13
  environment lacks numpy; that initial collection failure is retained).
- Chat core: 446 passed plus TypeScript test contracts. Dashboard library:
  build, checked dist and all 60 tests pass.
- Real Electron smoke on the merged/fixed native adapter passes isolation,
  authenticated spawn/terminal/send/output and disconnected refusal; owned
  daemon/Electron/tmux processes and generated credentials are cleaned up.
- Structure contract passes six layers; local structure owner remains pending
  configuration, as reported by the official checker.

## Hosted identity and remaining gates

Validation-only draft PR: `https://github.com/Suyogry/pentacle/pull/3`, with
auto-merge disabled. Frozen code candidate:
`6c46f233272b2d8495290ff79fc8556e4d8be00d`; latest hosted run `46471144646`.
Previous runs remain failures or explicit superseded cancellations.

- Final dependency-patched local Node gate at `87e2d5bb`: all 264 files pass,
  no runner or cleanup errors. Hosted `e2bbcd1b` also passes the full Node set,
  446 chat-core tests and 60 dashboard tests. Its frontend job failed only the
  stale workflow-order assertion after smoke was made independent; the complete
  eight aggregate/workflow controls pass after updating that assertion. The
  final aggregate still requires every partition and fails on any red unit shard.
- Full local browser gate at `750638a9`: 119 scenarios pass, zero failures;
  interrupt phase, retained-history recovery, paging and workspace defaults pass.
  Subsequent code changes affect only test fixtures/workflow checks/evidence.
- Official scheduled-job delta through `318f05bb` was independently accepted;
  both changed files plus required guards pass (62 tests), both launchers pass
  `zsh -n`. Job virtual environments stay under the respective job-owned home;
  no job was installed or activated.
- Full portable microphone suite: 485 tests and two subtests pass locally;
  hosted Linux also passes 485. The web-host dependency prerequisite now uses
  locked production-only npm installation; its actual authenticated transport
  passes from a fresh clone with that installation alone.
- Complete imported/repaired daemon fixture files: 219 pass, three explicitly
  soak-marked cases deselected by this focused target. One newly added RPC in
  a soak-marked null-intent case needed its own registered scratch credential;
  its separate actual-daemon execution now passes (one test).
- Native Electron capture initially failed at `capturePage` after the workflow
  assertions. The smoke now requests `stayAwake` for the owned capture and
  rejects an empty image. The confirmation passes the native workflow and
  credential/process cleanup. A fresh clean clone at `6c46f233` also builds the
  desktop and passes that complete native smoke with a nonempty screenshot.
  No production desktop setting changed for this harness repair.

## Fresh baseline classification

The first complete hosted unit run at `e2bbcd1b` tested merge checkout
`43b2ebf08240059ef02449f4ada5819e23655a9b`: 14,724 passed, 181 failed,
20 skipped and 115 passing subtests. All six shards completed; none was counted
from the earlier interrupted shard. Contract (20), web and CLI/shared jobs pass.
The unit result is red, not certified green.

Fresh macOS baseline/candidate executions use Python 3.13.18 and identical
dependency versions (only the editable project source differs). The initial
comparison selects the same 256 cases: 174 blocking plus two advisory baseline
failures versus 172 residual candidate failures, with 80 passes on each source
and four repaired backfill cases. The two baseline installed-service cases
execute in the old advisory partition and fail with the same exit 66/authentication-required
predicate. Incidental welcome byte totals and truncated process representations
differ; this does not change their cause. The other assertion messages match
after documented volatile-value normalization.

Six additional shared failures uncovered by the now-complete hosted inventory
were freshly run on both sources: six failures/four passes on each, with the
same failing predicates. Two soak-marked restore/watermark fixtures also fail
identically on both sources when explicitly selected with `-m soak`. A third
soak-marked case imported a new unauthenticated `await_spawn` RPC; it is repaired
and passes. This accounts for 178 ordinary residual failures plus two existing
soak-fixture failures. Final hosted inventory comparison confirms exactly that set.

The unit gate intentionally keeps out-of-directory soak cases blocking, as
`test_unit_separates_exhaustive_and_retains_out_of_directory_soak` explicitly
asserts. No marker, quarantine, skip, plugin selection or production policy was
changed to hide these failures. These particular soak fixtures remain
unqualified; an explicit `pytest tests/test_restart_input_residuals.py -m soak`
invocation reaches them, while the normal soak directory runner does not.

Complete local smoke comparison uses a 60-second signal watchdog, permitting
fixture cleanup and later cases to execute: unchanged fork has 59 passes and
ten failures across 69 cases; candidate initially has 81 passes and two failures
across 83 cases. Nine inherited socket assumptions were migrated to real
scratch operator authentication and anonymous denial. The new mobile projection
case now verifies anonymous denial and no fanout before a ping barrier; all 33
socket/projection cases pass. The remaining handoff timeout reproduces on
unchanged fork with the same watchdog. It is retained as a failure; no skip or
quarantine was added. Final full local smoke at `6c46f233` completes all 83 cases:
82 passed and only that inherited handoff timeout failed. The full 32-case
socket file and one projection case also pass separately. The final supported
hosted smoke remains red and incomplete as described below.

The supported smoke target stops on its first failure and uses a thread
watchdog. The local signal-watchdog run is complementary diagnostic evidence,
not a claim that the supported hosted smoke passed. Final review must preserve
that limitation and inspect owned-resource cleanup.

## Final hosted readback

Run `46471144646` tests code `6c46f233` using merge checkout
`c241f5bed5b5c704afb4da9cfa2c2b0cdafeabd1`, parents `0578f306` and `6c46f233`.
Its tree `6ef6c3d0336860fd2b71b8fe093bc45de2576080` equals the code candidate tree.
Contract, frontend, web and CLI/shared jobs pass. All six unit shards finish:
14,725 passed, exactly 180 freshly reproduced inherited failures, 20 skipped and
115 passing subtests. The case inventory is unchanged from the prior complete
run, no new skip appears, and no unexpected/missing failure ID remains.
All unit journals finish and source integrity stays clean before/after.

Supported smoke collects all 83 cases and completes 68 before the inherited
handoff test's 300-second thread watchdog exits pytest. Its result is
`missing_junit` / `journal_incomplete`, not a test pass. The attempt reports no
cleanup failure and GitHub completes its job orphan-process cleanup, but this
target emits no positive per-resource cleanup receipt after that exit. Keep
this explicit limitation. The complementary full local signal-watchdog run
unwinds its fixtures and executes all 83 cases (82 passed/one same baseline
timeout). The independent real Electron smoke positively verifies owned
daemon, Electron, tmux and credential cleanup.

`hosted-final.json` binds every partition, failure inventory, source identity
and raw receipt digest. Independent review confirms the inherited predicates
and complete unit inventories. The aggregate correctly remains red; this is
a classified source integration, not full certification or runtime activation.

## Delivery and closure

Independent final code/test/docs QA accepts exact candidate
`d6f68e4f351a8424246a75fd28d8c671e804f521` with these explicit limitations.
The laptop main is fast-forwarded and normally pushed at that source candidate;
the personal fork's exact remote main SHA is verified. Draft PR 3 is merged.
Authenticated runtime/configuration continuity and protected feature refs
remain unchanged. Runtime activation is outside this source-integration scope.
The subsequent closure commit moves this completed record and regenerates its
catalog; it changes no implementation, dependency, test or launch behavior.
The public failure comparison records counts and causes; private raw JUnit,
logs and process receipts retain the per-case details.

Raw local/hosted logs, process proofs and synthetic credential artifacts remain
outside public source. The evidence manifests bind their digests without exposing
private host configuration. Live main and its authenticated daemon remain at
the recorded preimage throughout validation. After source promotion, the same
running instance and configuration preimages are read back unchanged.
