---
id: work_pentacle__upstream_sync_20261121
title: Merge official Pentacle updates into the personal fork
type: work
status: in_progress
canonical: false
created_at: '2026-11-21'
updated_at: '2026-11-21'
source_path: work/in_progress/pentacle__upstream_sync_20261121/summary.md
machine: local
owner: maintainer
tags: [pentacle, integration]
related: [spec_pentacle__upstream_sync_20261121]
summary: Integrate current official main while preserving fork security, desktop compatibility, and feature branches.
---

# Upstream integration checkpoint

Merge `965c9257` now includes official `09a05467`. Its one conflict was resolved
by preserving the fork's seat-token/no-operator-credential proof and appending
upstream's authenticated assistant-priority proof; the complete file passes.
Every changed Python test passes (171), focused blocking admission/auth tests
pass (109), the complete Node gate exits zero and all changed Node executions
pass, both builds pass, production audit is zero, and the renewed disposable
daemon rehearsal passes anonymous-denial, authenticated websocket/CLI and owned
cleanup checks. The accepted pre-final candidate remains pinned at
`backup/pre-final-upstream-2026-11-21`; your fork remote remains `b9fce16c`.
Next: freeze evidence, new exact-candidate final QA, final refetch, normal push
and continuity readback. The live daemon, credentials, installed app and
protected feature refs remain unchanged.
