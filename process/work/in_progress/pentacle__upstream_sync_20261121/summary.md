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

Official main `7eee1de8` is fetched and compared with personal-fork main
`b9fce16c`. Independent spec QA found that the daemon runs source from the main
checkout, so main was restored and the sync branch moved to the isolated
`pentacle-upstream-20261121` worktree. The backup ref and live source/config
preimages are recorded, and an authenticated pre-promotion daemon-stats read
passed without restart. A merge simulation found one bounded test conflict; all
other shared files merge automatically. Next: bounded spec re-review,
contract-based conflict resolution, validation, and normal fork-main promotion.
No runtime, credential, installed app, or feature branch has been changed.
