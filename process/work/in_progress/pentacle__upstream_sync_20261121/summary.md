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

Merge commit `8aadca25` cleanly combines the accepted intermediate fork state
with official main `a4c7928e`. Renewed spec QA accepted the expanded plan, all
late changed tests and the complete Node gate pass, both builds pass, focused
fork authentication/Electron/mic/provider/limits checks pass, and a disposable
real daemon passed anonymous-denial plus authenticated websocket/CLI checks and
owned cleanup. The corrected broad selector has the same 217 classified
baseline failures as the accepted intermediate, with 53 additional passes.
Production npm dependencies audit clean; six moderate findings remain confined
to Electron packaging tooling and no breaking automatic fix was applied. The
live daemon, credentials, installed app and protected feature refs remain
unchanged. Next: final integrity/catalog evidence, exact-candidate independent
final QA, then final refetch, fast-forward promotion, normal push and continuity
readback.
