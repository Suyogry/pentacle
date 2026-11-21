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
`a4c7928e78cff0355a6a94370d217ed104dc5065` into personal-fork main from
`https://github.com/Suyogry/pentacle.git` at
`b9fce16c013694292b082b9452ee5476fc50d973`. Work in isolated worktree
`pentacle-upstream-20261121` on `sync/upstream-2026-11-21`; backup ref
`backup/pre-upstream-2026-11-21` pins the fork preimage. The live source
checkout remains on fork main until an accepted candidate is promoted. Merge
base is `c7c702d2043d392f6f6a340425265c1dfa79cb27`: 224 upstream-only and 44
fork-only commits. A final refetch after candidate `b0d118d3` was accepted
found that official main had advanced from `7eee1de8` to `a4c7928e`; backup ref
`backup/pre-late-upstream-2026-11-21` pins that accepted intermediate
candidate. The late delta contains 44 non-merge commits across 158 files and a
merge-tree simulation reports no conflicts.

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

The merge simulation reports one textual conflict in
`services/chat-stream-v2/tests/test_exchange_repair_checkpoint.py`. Resolve it
by retaining the fork's connection/auth fixture behavior and applying
upstream's non-placeholder report summary. Do not choose an entire side. Verify
there are no conflict markers or unexpected deletions of protected fork files.

This is a source integration and personal-fork push. PID 805 currently runs the
daemon directly from the main checkout, so integration and all pre-promotion
tests stay in the isolated worktree. Record the daemon command, source-tree,
launch-plist and credential-file metadata as private/preimage evidence. Run an
authenticated daemon-stats continuity read before and after main promotion;
the PID, instance identity, launch-plist hash and credential metadata must stay
unchanged. Do not restart the daemon or change credentials, service launch
configuration, installed desktop artifacts, provider accounts, or microphone
state. Main promotion changes the source files visible to that process, but an
unchanged PID proves no runtime activation of newly imported code.

## Acceptance and validation

- [x] Independent spec QA accepts the preservation boundaries and validation
  plan before the merge is finalized.
- [x] The merge contains both parent histories, resolves the single conflict by
  contract, preserves protected fork security/desktop behavior, and leaves all
  feature refs byte-identical.
- [x] Run conflict-file and affected authentication/mic/desktop/web tests,
  desktop and web builds, the repository Node gate, and the broad chat-stream
  daemon suite in an isolated environment. Classify failures against unchanged
  inputs; do not weaken tests or use automatic dependency fixes.
- [x] Run `git diff --check`, conflict-marker and ancestry checks, dependency
  audits, and verify no private credentials or runtime receipts enter the tree.
- [ ] Independent final QA accepts the frozen integration candidate and cold-
  reads the public setup/security documentation.
- [ ] Refetch both remotes, fast-forward local main only after acceptance, push
  normally to `Suyogry/pentacle` main, and verify remote main plus protected
  feature refs. Confirm authenticated daemon continuity before/after promotion
  with unchanged PID/instance/config preimages. No force push or runtime restart.

## Current checkpoint

Independent final QA accepted intermediate candidate `b0d118d3`, but the
required pre-promotion refetch found official main had advanced to `a4c7928e`.
That accepted candidate is pinned at `backup/pre-late-upstream-2026-11-21` and
has not been promoted. The late delta changes renderer/next lane and question
views, design-library code, provider freshness, admission/quarantine tooling,
agent-orch reliability code, and coordinated deployment/runtime code; it does
not change the fork's daemon `server.py`, mic server, Electron `main.js`,
preload bridge, dependency manifests or lockfile. Validate the expanded scope
with renewed spec QA, all new/changed Python and Node tests, the complete Node
gate, desktop/web builds, focused fork security/provider/limits checks,
integrity scans, and a new exact-candidate final QA. No runtime, credential or
installed app has changed.
