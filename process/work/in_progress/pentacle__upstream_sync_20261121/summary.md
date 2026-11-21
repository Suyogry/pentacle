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

Exact candidate `e16462a3` passed expanded validation and independent final QA,
but the required promotion refetch found official main advanced from
`a4c7928e` to `09a05467`. Your fork remote remains at its recorded preimage.
The final official delta is 10 commits (six non-merge), 29 files, covering
ranked assistant priorities, authenticated priority commands, lane activity UI,
and a store diagnostic race fix. Merge simulation reports one conflict in the
screen/operator proof test. Its resolution must preserve the fork's seat-token
path and no-operator-credential assertion while adding upstream's authenticated
assistant-priority proof coverage. The accepted candidate is pinned at
`backup/pre-final-upstream-2026-11-21`. Next: independent spec review of the
bounded catch-up, combined conflict resolution and proportionate exact-surface
validation, renewed disposable daemon rehearsal and exact-candidate
final QA, then another refetch, normal push and continuity readback. The live
daemon, credentials, installed app and protected feature refs remain unchanged.
