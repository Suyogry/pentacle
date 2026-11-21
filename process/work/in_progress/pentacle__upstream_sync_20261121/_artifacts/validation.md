# Upstream integration validation

Merge commit before the test-fixture/evidence repair:
`126f8bba24d120e018105d02b7b9f516b0e43cc2`.

The final candidate SHA is frozen explicitly when independent final QA is
dispatched; this file is part of that candidate.

Preimage fork main: `b9fce16c013694292b082b9452ee5476fc50d973`

Official main: `7eee1de89f3c8a8e52fd637445e6a95c984fc1de`

Latest official main discovered at the required pre-promotion refetch:
`a4c7928e78cff0355a6a94370d217ed104dc5065`.

Intermediate candidate `b0d118d3ce60cb9bdc3587aaf4ab45a5de5085bb`
received independent final QA acceptance but was not promoted because the
official ref advanced. It is pinned at
`backup/pre-late-upstream-2026-11-21`.

## Merge and isolation

- Independent spec QA accepted exact spec commit
  `1278aa6deaa9f790e2d58241544e4997ecda2a8c` after the live-checkout
  isolation repair.
- Merge commit `126f8bba24d120e018105d02b7b9f516b0e43cc2` has parents
  `1278aa6deaa9f790e2d58241544e4997ecda2a8c` and
  `7eee1de89f3c8a8e52fd637445e6a95c984fc1de`.
- The one conflict, `test_exchange_repair_checkpoint.py`, retained separate
  authenticated sockets and `from_stream_id` while accepting upstream's
  non-placeholder report summary. Its full file passes: 170 tests.
- `git diff --check`, conflict-marker scans and both-parent ancestry checks
  pass. The integration worktree is isolated from the live main checkout.
- Protected feature refs remain byte-identical:
  `9b2b0a5faddc342488c10afec1b0d21b3e602c10`,
  `7bda1cf7d871a4d37278d91f18058e5b464a3d4a`, and
  `c9757199674f79eac04b59e6ed0dc8f24488267f`.

## Passing gates

- `npm ci`: passed; 383 packages installed without automatic fixes.
- Mandatory daemon/operator/dead-connection/loopback/fanout/spawn auth set:
  98 passed, 10 skipped, one warning.
- All mic-server tests: 485 passed plus two subtests, 74.38 seconds.
- Conflict-file suite: 170 passed.
- Selected desktop security, mic security, authenticated web host/Tailscale,
  provider relogin/transport/UI/fork and web-server tests: passed.
- `npm run build:web`: passed.
- `npm run build:desktop`: passed.
- Full `npm test`, with the repository Python 3.14 virtual environment first
  on `PATH`: passed; every listed file reported `pass` and clean cleanup. The
  first concurrent attempt hit its global ceiling in `question_option_b`, but
  that file passed 13/13 in isolation and the serialized complete rerun passed.
- Production dependency audit, `npm audit --omit=dev --audit-level=moderate`:
  zero vulnerabilities.
- Full development audit: six moderate `minimatch` findings in the
  electron-builder toolchain. The suggested forced fix is breaking and was not
  applied.
- The integration-specific external-work fixture repair passes its exact test
  and the full affected file: 98 passed.

## Broad daemon classification

The non-smoke daemon suite, excluding the independently classified
`test_account_repin_state_machine.py`, completed in 2,728.32 seconds:
13,653 passed, 218 failed, 17 skipped, 6 deselected, 13 warnings, and 115
subtests passed. The failures were not treated as candidate regressions without
baseline comparison.

- 207 failures across 38 shared files reproduce on untouched fork main. A
  structured candidate/baseline comparison found exactly one candidate-only
  shared failure.
- Eight earlier alphabetic failures (three account-repin matrix, five
  admission-visibility) reproduce exactly on untouched fork main.
- Two failures in the upstream-only ordinary-recovery file reproduce on a
  pristine detached worktree at official `7eee1de8`; that file otherwise has
  43 passes.
- The one candidate-only failure was a newly imported test that inserted a
  fabricated `ConnectionTrust` credential ID. The fork correctly failed closed
  because the credential was absent from its registry. The test now issues and
  registers a scratch operator credential; production code is unchanged, the
  exact test passes, and the full 98-test file passes.

Additional pre-existing harness limits were reproduced on unchanged fork main:

- Socket connection diagnostics: 9 failed and 23 passed because the tests
  expect anonymous loopback authority that the fork intentionally removed.
- The lifecycle handoff smoke case times out waiting after unauthenticated
  setup on both candidate and fork main.
- The account-repin state-machine matrix exceeds both 60- and 120-second
  per-case ceilings on candidate and unchanged fork main.

These comparisons preserve the mandatory-auth contract rather than weakening
production behavior or tests to restore anonymous localhost access.

## Late upstream expansion

The mandatory final refetch found 58 additional upstream commits, 43 of them
non-merge, between `7eee1de8` and `a4c7928e`, changing 158 files. A merge-tree simulation
against `b0d118d3` succeeds without conflicts. The late delta adds next-web
lane/question views, design-library changes, provider-usage freshness,
admission/quarantine infrastructure, agent-orch reliability work, and
coordinated deployment/runtime changes. It does not touch daemon `server.py`,
the mic server, Electron `main.js`, the preload bridge, `package.json`, or
`package-lock.json`. The expanded candidate requires renewed spec and final QA,
all new/changed Python and Node tests, the complete Node gate, both builds,
focused fork security/provider/limits checks, the applicable broad daemon gate,
a disposable real-daemon rehearsal and final integrity/readback gates. The
rehearsal must use scratch credentials and paths and must not touch the live
daemon. Unchanged live PID after promotion establishes continuity/no restart,
not broad runtime certification.

## Expanded candidate validation

- Late merge `8aadca2560ce421613fbf346e4873a8d651544ad` has parents
  `ccd294546cb5eeabb4b6e8375f904ea2fe576cca` and
  `a4c7928e78cff0355a6a94370d217ed104dc5065`. Both the official tip and
  intermediate candidate `b0d118d3` are ancestors; the merge was conflict-free.
- Renewed independent spec QA accepted exact spec commit `ccd29454` before the
  late merge. No protected feature ref moved.
- Dependency install passed with 383 packages. Production `npm audit` reports
  zero vulnerabilities. The full audit reports six moderate `minimatch`
  findings in the electron-builder packaging chain; its offered forced change
  is breaking and was not applied.
- The exact-candidate full Node gate ran in a disposable accepted-base checkout
  so the newly imported admission policy could evaluate the post-promotion
  base. It passed with exit code zero: 173 blocking files passed, 67 unadmitted
  fork files ran advisory and passed, no runner or cleanup errors, and source
  identity stayed clean at `8aadca25`.
- All late changed Python files passed against that accepted-base checkout:
  618 passed, one skipped, 129 subtests passed. Both `build:web` and
  `build:desktop` passed and left source clean.
- Focused fork desktop isolation, microphone security, web/Tailscale auth,
  provider relogin/transport/UI, provider usage/limits and settings tests passed
  across 15 Node files. The Python daemon-auth boundary set passed: 268 passed,
  four skipped, one deprecation warning.
- The broad non-smoke/non-soak daemon execution completed in 2,980.04 seconds.
  An explicit `-m not quarantined` initially overrode `pytest.ini`'s combined
  `not soak and not quarantined` selector and admitted four soak-marked tests;
  two passed and two failed. Selector collection proves the proper blocking
  gate deselects those four plus the two accepted quarantines. The corrected
  result is therefore 13,706 passed, 217 failed, 17 skipped, six deselected and
  115 subtests passed. Cache node-ID comparison shows all 217 failures are
  identical to the already classified intermediate baseline after its repaired
  auth fixture; late upstream adds 53 blocking passes and no new blocking
  failure.
- A disposable real daemon launched candidate source with an owned temporary
  home, private 0600 scratch registry/token, scratch databases and disabled
  external background integrations. An anonymous hello was denied with
  `authentication_required`; authenticated hello/snapshot, `daemon.stats`,
  account status and empty session inventory passed. The real stats CLI and
  `agent-orch list` both passed. The owned PID exited and the scratch directory,
  credentials and databases were removed. No live path, credential, daemon or
  installed application was used or changed.
- Final `git diff --check`, both-parent ancestry, conflict-marker scan and
  tracked private-path/key-envelope scan pass. The protected feature refs still
  resolve exactly to `9b2b0a5f`, `7bda1cf7` and `c9757199`. Catalog generation,
  source-only validation and full validation pass; five unrelated pre-existing
  stale-work warnings remain.

## Pre-promotion live continuity preimage

- Live daemon PID: `805`; source checkout restored to fork main before merge.
- Tracked chat-stream source digest: `48bc43a014cc8bd036fa1745e462cb1b08f167caf058533621a2cfcc6d7e40a3`.
- Launch-plist SHA-256: `572a4dc56213d6b5417c8583cd3fa7b95d5271e54a08b2b7cf65c39114333866`.
- Operator credential metadata: regular private file, mode `0600`, 219 bytes;
  no secret content was read into evidence.
- Authenticated `daemon.stats` read: passed; lifecycle instance is bound to PID
  805. Private command/path receipt remains outside the public tree.

Independent spec QA cycle 1 rejected integration in the live source checkout.
The sync branch now has a dedicated worktree and the spec requires unchanged
PID/instance/config readbacks around promotion.

## Final promotion refetch

Independent final QA accepted exact candidate `e16462a3`, but the required
promotion refetch advanced official main from `a4c7928e` to `09a05467`; fork
remote main remained `b9fce16c`. The final official range contains 10 commits,
six non-merge commits and 29 changed files. It touches lane UI, authenticated
assistant-priority commands, daemon `server.py`, `store.py`, priority modules
and their tests, and removes one quarantine entry. Merge simulation against the
accepted candidate reports one conflict in
`services/agent-orch/tests/test_screen_operator_proof.py`. The combined
resolution contract preserves the fork's seat-token/no-operator-credential
coverage and adds upstream's authenticated assistant-priority proof case. The
accepted candidate is pinned at
`backup/pre-final-upstream-2026-11-21`; promotion remains stopped pending
renewed bounded validation and exact-candidate final QA.

## Final delta integration validation

- Independent spec QA accepted the repaired final-delta contract at
  `64e7c55addb5339ac1cb722cdf14fc1e64001aec`.
- Merge `965c92577ef5d6a6daee6a5e02df0cf8e57b6a6c` has parents
  `64e7c55a` and official `09a05467`. The one conflict in
  `test_screen_operator_proof.py` retains the fork's seat-token fixture path,
  request selection and no-operator-credential regression and appends upstream's
  authenticated assistant-priority proof. After the independent-QA repair below,
  its complete file passes: 48 tests.
- All six changed Python test files pass: 176 tests. This covers priority CLI,
  full proof-file behavior, assistant brief/lane/priorities and the store
  diagnostic test removed from quarantine. A focused blocking
  admission/quarantine and daemon authentication boundary set passes: 109 tests
  with one existing websockets deprecation warning.
- The complete accepted-base Node gate exits zero with 170 blocking files
  passing, 70 fork files executed advisory, no runner or cleanup error, and a
  clean source identity at `965c9257`. The three changed Node files each have
  execution exit zero and clean cleanup. The unadmitted `run_tests_bounds` file
  retains one pre-existing advisory oracle failure: its nested fork-modified mic
  adapter executes successfully but is labeled `advisory`, while the old oracle
  demands the literal status `pass`. The identical internal failure is present
  in the accepted `8aadca25` summary; it is not introduced by this delta and no
  blocking gate is affected.
- Web and desktop builds pass. Production npm audit remains zero; the full audit
  retains the same six moderate electron-builder/minimatch packaging findings
  and no breaking automatic fix was applied.
- A renewed disposable real daemon passed anonymous denial, authenticated
  hello/snapshot, daemon stats, account status, empty session inventory, the
  real stats CLI and `agent-orch list`. Its owned process exited and its scratch
  credentials, stores and directory were removed.
- Final ancestry, `git diff --check`, conflict-marker, tracked private-material
  and protected-feature-ref checks pass. The live checkout, daemon, launch
  configuration, credentials, microphone state and installed app remain
  untouched.

## Independent-QA priority credential repair

- Independent final QA rejected candidate `ca2c025e`: upstream's new priority
  branch selected the operator proof path for a resolved seat identity, allowing
  an ambient operator envelope to replace the worker seat credential. All other
  review checks passed, but promotion remained stopped.
- Repair `80d40a01` now selects `_operator_envelope_rpc` only for an actual
  operator identity. Five new list/add/move/remove/owner regressions run as a
  seat, forbid both operator credential loaders, and prove the hello carries the
  seat id/token with no `auth_v2`. The complete proof file passes: 48 tests.
- The renewed changed-Python set passes 176 tests; the focused blocking
  admission/quarantine and daemon-authentication set passes 109 tests. The only
  warnings are the already-recorded store diagnostic mark warning and websocket
  deprecation warning.
- A clean accepted-base clone at `80d40a01`, with the project Python first on
  `PATH`, completed the full Node gate with exit zero: 170 blocking files pass,
  70 fork files run advisory, and there are no runner or cleanup errors. All
  three final-upstream Node files execute with exit zero and clean cleanup. The
  same pre-existing advisory `run_tests_bounds` status-oracle failure remains;
  it does not affect the blocking gate.
- Web and desktop builds pass. Production npm audit remains zero; the full audit
  remains the same six moderate electron-builder/minimatch packaging findings
  whose automatic complete fix is breaking.
- A fresh disposable enforced-auth daemon proves anonymous hello denial with
  `authentication_required`, authenticated daemon stats, an empty authenticated
  session listing, and authenticated `assistant.priorities.list` revision zero.
  The owned daemon exited and its scratch registry, token, stores and directory
  were removed. The live daemon and checkout were not used or changed.
