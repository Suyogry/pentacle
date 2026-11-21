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

Intermediate candidate `b0d118d3` cleanly merged official `7eee1de8` with
personal-fork main `b9fce16c`, passed its gates and received independent final
QA acceptance. The required pre-promotion refetch then found official main had
advanced to `a4c7928e`, so nothing was pushed. The accepted intermediate is
pinned at `backup/pre-late-upstream-2026-11-21`; a merge-tree simulation of the
58-commit (43 non-merge), 158-file late delta reports no conflicts. The live daemon,
credentials, installed app and protected feature refs remain unchanged. Next:
renewed spec QA, merge the late delta, run expanded broad validation plus a
disposable real-daemon rehearsal and a new exact-candidate final QA, then
refetch, promote, push and read back continuity.
