---
id: spec_pentacle__upstream_sync_20261130
title: Integrate November 30 official Pentacle updates
type: spec
status: completed
canonical: false
created_at: '2026-11-30'
updated_at: '2026-11-30'
completed_at: '2026-11-30'
source_path: work/completed/pentacle__upstream_sync_20261130/spec.md
machine: local
owner: maintainer
tags: [pentacle, integration]
related: [work_pentacle__upstream_sync_20261130]
summary: Merge official main while preserving fork security and accepting authorized Codex bypass.
---

# Scope and tracking

Owner: root integration lead. User authorizes a clean upstream merge and the
official Codex approvals/sandbox bypass. Existing authorization includes normal
push to the personal fork. This is source integration, not runtime deployment.

Intended and observed checkout: `pentacle-upstream-20261130`, branch
`sync/upstream-2026-11-30`, origin `https://github.com/Suyogry/pentacle.git`.
Fork base: `0578f30661f16a9727f44d3617ffe6f503ddc20e`; official
`https://github.com/HJK6/pentacle.git` main:
`281efe7d473ccc892cb0ca828e09e495adb2ca06`. Common ancestor:
`09a0546788db790cdcc9eb3a3dae904fafa9c670`.
Simulation: 1002 upstream-only commits, 920 changed files, 18 conflicting files.
Record exact checkout/remote/branch/base readbacks before implementation.

The November 30 remote recheck found official advanced to
`318f05bb8f795ac2b3cb1e687e66403fc7d071d9`: four additional commits touching
only the daily-main/nightly-soak launch scripts and their two test files.
Merge simulation against `87e2d5bb` is conflict-free. Integrate this bounded
delta after independent scope review; run both complete changed Python files,
shell syntax checks and inspect their environment/isolation behavior. The
unchanged application/runtime/browser/credential gates retain their evidence;
the exact final code still receives final review and remote readback.

# Integration contract

Preserve both histories and import official features, performance, recovery,
storage, UI and test infrastructure. Accept official Codex
`--dangerously-bypass-approvals-and-sandbox`, explicitly approved by the user.
Keep mandatory daemon authentication on localhost, operator/seat credential
separation (including screen and priorities), revocation and private egress,
mic token/Host/Origin checks and authenticated web transport, isolated Electron
desktop, sign-in/private-profile/limits compatibility and dependency upgrades.
Never resolve conflicts by taking a whole side without inspecting both changes.
Audit automatically merged security surfaces as well as conflict files.

Protected feature branches stay unchanged: agent work at `9b2b0a5f`, optional
context at `7bda1cf7`, intelligent routing at `c9757199`. Do not integrate them.
No provider calls/login, physical audio, service restart, credential/config
changes, or installed app replacement. Discover current live processes afresh;
prior process identifiers are not authoritative. Keep validation isolated and only release
owned resources. Backup fork main before promotion; use fast-forward and normal
push only, with remote preimage/ref checks and process continuity readbacks.

# Acceptance and validation

1. Independent spec review before locking the plan.
2. Resolve all 18 conflicts, audit auth/client/web/build/dependency integration,
   preserve fork files and protected refs; conflict/private-material/diff scans.
3. Install locked dependencies in isolation; web and desktop builds; production
   and complete audits, classifying inherited tooling findings without forced fixes.
4. Run full root Node gate with project Python and authentic accepted-base Git
   metadata, inspect executions of fork advisory tests separately. Run daemon
   and CLI suites plus focused mic, Electron, sign-in, limits, seat/operator,
   anonymous denial, revocation/egress and new protocol/recovery regressions.
   Use the supported `gate_env.py prepare`/preflight path and upstream toolchain
   contract (Python 3.13, Node 22, macOS tmux 3.7 and usable Chrome). Require
   `v2-merge` (contract, unit and smoke), `cli-pytest`, `shared-pytest`,
   `npm-test`, and `web-gate`, plus named fork mic/Electron/authentication
   regressions. Inventory failing prerequisites with a concrete resolution or
   independent review of an adequate equivalent; unavailable gates cannot
   silently become optional. Classify failures against corresponding unchanged
   fork or official inputs. Do not weaken tests or reuse the Nov 21 broad result
   for changed runtime/harness surfaces. Exercise applicable hosted checks on a
   validation branch, with a validation-only draft PR if its trigger requires
   one, auto-merge disabled and tested checkout identity recorded.
5. Run a disposable real authenticated daemon/client rehearsal, including
   anonymous denial, operator stats/list, worker no-operator fallback and clean
   process/store/credential cleanup. No live personal daemon mutation.
6. Validate process catalogs and public docs; freeze exact candidate and evidence
   for independent final code/test/docs review. Repair valid blocking findings.
7. Recheck remote heads; on fork movement reconcile before push. New upstream
   changes require proportionate review/gates. Promote accepted candidate,
   verify remote SHA, clean checkout and protected refs, report runtime limits.

# Current checkpoint

Shipped source integration: official `318f05bb` and fork `0578f306` are both
ancestors of accepted source candidate `d6f68e4f`; tested code is `6c46f233`.
Independent final code/test/docs QA returns ACCEPT with the classified gate
limitations in `_artifacts/validation.md` and `_artifacts/final-qa.md`.
The clean laptop main was fast-forwarded to `d6f68e4f`, pushed normally to the
personal fork, and its exact remote SHA read back. The validation draft PR is
merged. Protected feature refs and authenticated runtime/configuration
continuity match their preimages. The final closure edit changes only this
work record and its generated catalog. No runtime activation was performed.

## Finite failure classification

The full hosted unit run exposed inherited anonymous-client fixture failures,
plus newly imported fixtures requiring scratch authentication/staging. Repair
the new fixtures with real credentials, preserving the production assertions.
Independent prerequisite QA accepts fresh candidate/baseline comparison: every
residual shared failure must reproduce on untouched `0578f306` with the same
interpreter/dependencies and failing predicate. Cache node IDs are leads only.
Complete all six final hosted shards, the independent supported smoke target,
the full browser gate and complete changed fixture files. Require no unexplained
candidate-only failures, new timeouts, collection or cleanup errors. Preserve
case collection and quarantine scope. Retain red CI honestly for inherited
failures; this path does not claim a green full suite or full certification.
No broad fixture rewrite or production-authentication relaxation is in scope.

## Retro

Real registered credentials must accompany imported native fixtures; anonymous
bootstrap assumptions cannot establish application regressions. Real Electron
IPC and build-URL checks caught adapter omissions that static merging missed.
Complete inventories and fresh paired baselines kept existing failures visible
without weakening upstream coverage or claiming full certification.
