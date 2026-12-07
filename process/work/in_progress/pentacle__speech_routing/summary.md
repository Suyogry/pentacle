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

Wave 0+1 committed (f24655e4 plus review repairs 4a214ec2) on
feat/voice-companion; independent implementation review accepted the repairs and
the supported npm and web gates pass. Not pushed or deployed. The user's
conversational-experience decisions are specified (new Wave 3, Wave 2 split into
HTTP and Realtime WebSocket) and passed independent spec review. Next: Wave 2a
packet and review. External Mac/API/native/car acceptance remains active.
