---
id: work_pentacle__speech_routing
title: Local-first STT and TTS with cloud fallback
type: work
status: in_progress
canonical: false
created_at: '2026-12-06'
updated_at: '2026-12-06'
source_path: work/in_progress/pentacle__speech_routing/summary.md
machine: local
owner: maintainer
tags:
- pentacle
summary: Separate speech services from conversation reasoning and route each capability
  independently.
related:
- spec_pentacle__speech_routing
---

# Checkpoint

Spec/contract QA accepted. Implementation commissioned 2026-12-06. Wave 0 (worker
default port 7798) and Wave 1 (media-only worker, Node cloud STT/Responses/TTS
reference chain with turn-group authority) implemented in source, uncommitted;
focused gates pass. Next: commit candidate, full npm/web gate, independent Wave 1
review; Wave 2 reviewed before start. External Mac/API/native/car acceptance
remains active in the parent goal. See spec checkpoint for evidence locations.
