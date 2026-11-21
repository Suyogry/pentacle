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

Official main `7eee1de8` is merged with personal-fork main `b9fce16c` in the
isolated `pentacle-upstream-20261121` worktree. Merge commit `126f8bba` retains
both histories and resolves the one predicted test conflict by preserving the
fork's authenticated connection behavior plus upstream's real report summary.
Focused security, mic, desktop, web and conflict tests pass, both builds pass,
and the full Node gate passes. Broad daemon failures were compared against the
unchanged fork and official upstream; the only integration-specific issue was
an imported test that invented an unregistered operator credential. Its
scratch fixture now issues a real credential and the complete affected file
passes. The live daemon, credentials, installed app and protected feature refs
remain unchanged. Next: independent final QA, refetch, normal main promotion,
push and continuity readback.
