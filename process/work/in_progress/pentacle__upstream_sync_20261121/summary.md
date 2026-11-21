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

Merge `965c9257` includes official `09a05467`. Independent QA then caught that
the new priority client could replace a resolved worker-seat credential with an
ambient operator envelope. Repair `80d40a01` limits operator proof to actual
operator identity and adds five seat negative regressions. Every changed Python
test passes (176), focused blocking admission/auth tests pass (109), the clean
accepted-base Node gate exits zero, both builds pass, production audit is zero,
and a renewed disposable enforced-auth daemon passes anonymous denial plus
authenticated stats/list/priorities and owned cleanup. The accepted pre-final
candidate remains pinned at `backup/pre-final-upstream-2026-11-21`; your fork
remote remains `b9fce16c`. Next: freeze evidence, fresh exact-candidate final QA,
final refetch, normal push and continuity readback. The live daemon,
credentials, installed app and protected feature refs remain unchanged.
