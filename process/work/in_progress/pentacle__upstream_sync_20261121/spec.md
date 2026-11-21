---
id: spec_pentacle__upstream_sync_20261121
title: Merge official Pentacle updates into the personal fork
type: spec
status: in_progress
canonical: false
created_at: '2026-11-21'
updated_at: '2026-11-21'
source_path: work/in_progress/pentacle__upstream_sync_20261121/spec.md
machine: local
owner: maintainer
tags: [pentacle, integration]
related: [work_pentacle__upstream_sync_20261121]
summary: Integrate current official main while preserving fork security, desktop compatibility, and feature branches.
---

# Official upstream integration

## Scope and tracking

Merge official `https://github.com/HJK6/pentacle.git` main at
`09a0546788db790cdcc9eb3a3dae904fafa9c670` into personal-fork main from
`https://github.com/Suyogry/pentacle.git` at
`b9fce16c013694292b082b9452ee5476fc50d973`. Work in isolated worktree
`pentacle-upstream-20261121` on `sync/upstream-2026-11-21`; backup ref
`backup/pre-upstream-2026-11-21` pins the fork preimage. The live source
checkout remains on fork main until an accepted candidate is promoted. Merge
base is `c7c702d2043d392f6f6a340425265c1dfa79cb27`: 224 upstream-only and 44
fork-only commits. A final refetch after candidate `b0d118d3` was accepted
found that official main had advanced from `7eee1de8` to `a4c7928e`; backup ref
`backup/pre-late-upstream-2026-11-21` pins that accepted intermediate
candidate. The late delta contains 58 total commits, 43 of them non-merge,
across 158 files; a merge-tree simulation reports no conflicts.
After exact candidate `e16462a3` received final QA acceptance, the required
promotion refetch found a final 10-commit (six non-merge), 29-file official
delta from `a4c7928e` to `09a05467`. It adds ranked assistant priorities,
authenticated priority CLI commands, lane activity presentation and the store
diagnostic race repair; it also removes one accepted quarantine entry. Merge
simulation against `e16462a3` reports one conflict in
`services/agent-orch/tests/test_screen_operator_proof.py`. Resolve it by
preserving the fork's seat-token fixture path, request selection and
no-operator-credential regression, then appending upstream's authenticated
`test_assistant_priorities_operator_uses_proof`; do not take either whole side.
Backup ref
`backup/pre-final-upstream-2026-11-21` pins that accepted candidate.

The separate feature branches remain unchanged: agent-work observability at
`9b2b0a5faddc342488c10afec1b0d21b3e602c10`, optional code context at
`7bda1cf7d871a4d37278d91f18058e5b464a3d4a`, and intelligent routing at
`c9757199674f79eac04b59e6ed0dc8f24488267f`.

## Integration contract

Preserve both histories and accept upstream product, daemon, web-next, lane,
advisor, recovery, CI, and documentation work. Retain the fork's mandatory
daemon authentication (including localhost), mic token/Host/Origin boundary,
authenticated web proxy, Electron isolation and desktop compatibility,
provider sign-in/limits fixes, dependency upgrades, and private-credential test
boundaries. Do not promote any feature branch into main.

The original merge through `7eee1de8` reported one textual conflict in
`services/chat-stream-v2/tests/test_exchange_repair_checkpoint.py`. Resolve it
by retaining the fork's connection/auth fixture behavior and applying
upstream's non-placeholder report summary. Do not choose an entire side. Verify
there are no conflict markers or unexpected deletions of protected fork files.
That conflict is already resolved in intermediate merge `126f8bba`; the late
`b0d118d3` + `a4c7928e` merge simulation reports no conflicts.

This is a source integration and personal-fork push. PID 805 currently runs the
daemon directly from the main checkout, so integration and all pre-promotion
tests stay in the isolated worktree. Record the daemon command, source-tree,
launch-plist and credential-file metadata as private/preimage evidence. Run an
authenticated daemon-stats continuity read before and after main promotion;
  the PID, instance identity, launch-plist hash and credential metadata must stay
unchanged. Do not restart the daemon or change credentials, service launch
configuration, installed desktop artifacts, provider accounts, or microphone
state. Main promotion changes the source files visible to that process, but an
unchanged PID proves process continuity and no restart, not broad runtime
certification or impossibility of lazy imports.

## Acceptance and validation

- [x] The intermediate `7eee1de8` candidate received independent spec and
  final QA, retained both histories, resolved its one conflict by contract,
  preserved protected refs and completed its recorded focused/Node/build,
  broad-daemon classification, integrity and audit gates.
- [x] Renewed independent spec QA accepts the expanded `a4c7928e` scope and
  validation plan before the late merge is performed.
- [x] The final merge contains `a4c7928e`, preserves the intermediate fork
  security/desktop behavior and leaves all protected feature refs byte-identical.
- [x] Run all new/changed Python and Node tests, the complete Node gate, both
  builds, focused fork security/provider/limits checks and the applicable broad
  daemon gate on the expanded candidate. Classify failures against unchanged
  fork or pristine-upstream inputs; do not weaken tests or use automatic fixes.
- [x] Run a non-promoting real-adapter rehearsal using a disposable daemon
  process, scratch store and credential registry, real websocket/CLI clients
  and bounded cleanup. Prove authenticated stats/ping, anonymous denial,
  relevant provider/status reads, process exit and removal of only owned
  temporary resources. Do not reuse the live daemon, credentials or paths.
- [x] Rerun `git diff --check`, conflict-marker and ancestry checks, dependency
  audits, credential scans and process catalog validation on the expanded
  candidate.
- [x] Independent spec QA accepts the final `a4c7928e..09a05467` catch-up and
  its proportionate validation: every changed/new Python and Node test, the
  complete Node gate, both builds, focused fork auth/security regressions,
  quarantine/admission checks, exact changed daemon/store/priority files and a
  renewed disposable authenticated daemon rehearsal. Reuse the already
  classified 13,923-case broad result only outside this final delta's changed
  surfaces; do not claim unexecuted broad coverage. Run the entire conflict
  file plus wsclient/priority CLI and seat/operator authentication regressions
  after the combined resolution.
- [ ] Independent final QA accepts the frozen integration candidate and cold-
  reads the public setup/security documentation.
- [ ] Refetch both remotes, fast-forward local main only after acceptance, push
  normally to `Suyogry/pentacle` main, and verify remote main plus protected
  feature refs. Confirm authenticated daemon continuity before/after promotion
  with unchanged PID/instance/config preimages. No force push or runtime restart.

## Current checkpoint

Independent final QA rejected `ca2c025e` because the new priority client could
replace a resolved worker-seat credential with an ambient operator envelope.
Repair `80d40a01` restricts the proof route to actual operator identity and adds
five list/add/move/remove/owner seat regressions that forbid both operator
loaders and prove seat-token hello. The complete proof file passes (48), all
final-delta Python tests pass (176), the blocking admission/authentication set
passes (109), the clean accepted-base Node gate exits zero, both builds pass,
production audit is zero, and a renewed disposable enforced-auth daemon proves
anonymous denial plus authenticated stats/list/priorities. Next: freeze the new
evidence commit, obtain fresh exact-candidate independent final QA, then refetch,
promote, push and perform continuity readback. No live runtime, credential or
installed app has changed.
