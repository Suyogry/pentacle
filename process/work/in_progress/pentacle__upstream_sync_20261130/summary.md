---
id: work_pentacle__upstream_sync_20261130
title: November 30 official integration checkpoint
type: work
status: in_progress
canonical: false
created_at: '2026-11-30'
updated_at: '2026-11-30'
source_path: work/in_progress/pentacle__upstream_sync_20261130/summary.md
machine: local
owner: maintainer
tags: [pentacle, integration]
related: [spec_pentacle__upstream_sync_20261130]
summary: Isolated upstream merge with authorized Codex bypass and preserved fork boundaries.
---

Fork `0578f306`; official `318f05bb`; isolated branch
`sync/upstream-2026-11-30`, code freeze `6c46f233`. Plan QA accepted, conflicts
resolved, native lane/preload, web build and authenticated fixture compatibility
repaired. User accepts official Codex bypass. Browser/Node/CLI/shared/core/mic/
contract/native checks pass within the documented input bounds. Complete hosted
units expose inherited failures; fresh paired comparisons and their limitations
are recorded in `_artifacts/validation.md`. Final hosted run `46471144646` finishes
with 180 exactly matched inherited unit failures and the same inherited smoke
timeout; no case is lost and no new skip appears. Independent final QA and
documentation readback remain before normal promotion/push.
No selection or quarantine was weakened. Main, live daemon and separate feature
refs remain unchanged.
