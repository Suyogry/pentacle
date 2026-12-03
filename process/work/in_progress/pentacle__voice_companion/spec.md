---
id: spec_pentacle__voice_companion
title: Optional conversational voice companion
type: spec
status: in_progress
canonical: false
created_at: '2026-12-01'
updated_at: '2026-12-02'
source_path: work/in_progress/pentacle__voice_companion/spec.md
machine: local
owner: maintainer
tags: [pentacle, voice]
summary: Add an optional interruptible voice companion attached to the existing persistent assistant.
related: []
---

# Goal and ownership

The user authorizes implementation of an optional conversational voice companion:
spoken commands, concise factual results, agent status, side conversations,
corrections and spoken answers to pending operator questions. The persistent
assistant retains task and execution ownership. No extra per-tool approvals are
introduced. Lead implements the server/client contract; bounded mobile work and
independent spec/final review are delegated. All requirements below remain active
until implemented and validated or explicitly handed off with their prerequisites.

## Tracking

Intended and actual server repository: pentacle, authoritative origin
https://github.com/Suyogry/pentacle.git. Base origin/main and merge-base
593909f923f8655eb6dbb99166cde1a8af06473a. Isolated development checkout
pentacle-voice-companion, branch feat/voice-companion. The running main checkout
is not an implementation or deployment target. Mobile source is the separate
HJK6/pentacle-mobile repository, base 9ed6d526bf67aa00c0a79411213aad6f581e6340;
no mobile fork/push has been authorized separately. Record actual candidate trees,
gate evidence and independent verdict before closure.

## Current behavior and prerequisites

The daemon already authenticates operators, routes canonical assistant input,
retains send receipts and publishes typed activity. The web host owns its existing
authenticated daemon connection. Room-mic capabilities authorize local playback
only. Mobile currently delivers retained recordings only unlocked/foreground;
its recording module owns the process audio session. Its scene plugin requires
one exact phone scene. Privileged lifecycle consent uses a biometric signing key;
it is not a generic task-query approval and cannot be weakened for voice.

GPT-Live supplies transcript fragments without a finalized input-turn boundary.
Spec review therefore selects OpenAI Realtime for the initial speech engine: it
supports WebRTC, authenticated server sideband, committed input item IDs and final
input transcription events. GPT-Live remains an evaluated future alternative. Cloud audio
and provider API usage charges must be disclosed. API credentials/access have
not been established. Full Xcode/CarPlay SDK, entitlement/signing and actual car
are unavailable; portable source checks cannot establish native or acoustic proof.

## Desired contract

1. Disabled by default. Reuse the web host and daemon connection; no parallel
   orchestrator, public mic endpoint, room-mic capability or command interpreter.
   Every voice HTTP request requires existing web authentication and exact pinned
   Host/Origin checks; native origin-less access is explicit and authenticated.
   Keys and state paths stay server-side. No paid session or microphone starts
   without an explicit user start action. No service or provider login changes.
2. OpenAI Realtime is the initial optional speech engine. Provider
   API origin is fixed, keys private, payload/time bounds explicit. Home server
   owns session mapping and sideband events. Untrusted client/provider fields
   cannot select daemon verbs, assistant identity, credentials or arbitrary URLs.
   Conversation follows short replies, necessary clarifications, natural yielding,
   side conversations and explicit distinction between stop speaking and cancel.
3. Disable automatic provider response creation. Only the server may create a
   response after BOTH input_audio_buffer.committed and
   conversation.item.input_audio_transcription.completed identify the same user
   audio item. Persist item/turn epoch, exact final transcript and server-issued
   response event ID/metadata before response.create. Accept tool calls only from
   that response; never infer ownership from the latest item at tool arrival.
   New speech_started supersedes every undispatched call from an earlier epoch;
   if prior committed speech is still pending, wait for every pending final item
   and include all in the next bounded request. Failed/missing ASR produces a
   clarification without dispatch. No quiet timer or partial transcript grants
   authority. Corrections after actual dispatch become new instructions, with no
   rollback claim. Persist request identities and original transcript evidence
   before dispatch. Preserve negations, constraints and corrections. Dispatch through the existing
   canonical assistant with stable message/request IDs and bounded context. Any
   uncertainty is reconciled with the daemon receipt, never blind resubmission.
   Recover context after server restart; work continues when audio disconnects.
4. Agent/task summaries read canonical snapshots and typed assistant publications.
   Acknowledgment, response completion and task completion remain distinct.
   Publish concise correlated updates, coalesce progress, and do not read raw
   terminal output or hidden reasoning. Label unavailable/stale data explicitly.
   Delivery to the model is not proof of audible playback. Track those separately.
5. Ordinary operator questions may be presented as a bounded single pending
   decision with original text/options, question/producer identity, content digest,
   expiry and one-use state. An explicit spoken decision must bind to that window,
   be revalidated against current daemon state and acknowledged only on a real
   receipt. Multiple/unpresented/stale questions or uncertain answers never grant
   authority. Preserve existing signed/biometric lifecycle consent unchanged.
   Do not broaden scoped client rights or expose arbitrary RPC/approval bypasses.
6. Provide an authenticated, responsive browser voice surface and a shared native
   client contract. Explicit start/end/mute, visible connection/mic/backend state,
   actionable errors, bounded ICE/connect/shutdown, no automatic mic restart,
   no API key in the browser, cleanup on every failure and data-channel close.
   Native CarPlay source extends the existing mobile app, uses a process-owned
   audio lease shared with retained recording, and preserves the phone scene and
   disabled behavior. Native WebRTC/session logic is independent of RN screens.
7. Conversation persistence is private/bounded and single-owner; no secrets/audio
   or private transcripts in committed evidence. Sessions have idle/absolute limits,
   owner checks, explicit close, resource ceilings and graceful provider teardown.

## Validation plan (pending independent review)

Also test late negation/scope constraints, new speech before old calls finish,
reordered commit/final-ASR events, stale response metadata, missing ASR, response
cancellation, parallel duplicate tool calls and assistant speech resembling commands.
Use fake provider and daemon boundaries for deterministic adversarial tests,
plus real loopback HTTP/WebSocket fixture adapters and browser UI journeys.
Cover disabled/unauthenticated/cross-origin/Host refusals before effects; request
limits; secret redaction; deduplicated transcript/delegation replay; fragmented
speech, late/missing transcripts and corrections; stable dispatch and receipt
recovery after restart; stale or cross-session decisions; progress/result truth;
sideband failure/close/timeout, reconnect and microphone/resource cleanup.
Run relevant existing web auth/build/daemon-client/voice regressions and builds.
Record unrelated baseline failures without modifying their tests. Independent
final review must include actual negative controls and cold documentation read.

Mobile: native policy/lease tests, scene/config generation, existing recorder and
consent regressions, unit/typecheck/validate as available. Full Xcode native build,
signed locked-phone CarPlay, interruptions/routes and actual wired/wireless car
proof require those external prerequisites. Live provider latency/accuracy/cost
evaluation requires API access and explicit microphone participation; no synthetic
test is reported as this acceptance. Keep these criteria outstanding if unavailable.

## Checkpoint

Independent spec QA accepted the committed/final-ASR boundary. Initial server
source candidate 494552a7 received REJECT for permissive readback matching,
response-failure inference retry, and unbounded response creation. First repair
adds exact semantic-preserving readback, terminal response fencing, durable
response event correlation and deadlines. Cross-client playback epochs prevent
late events undoing Stop Speaking; setup receives its control lease only once
its answer is ready. Seventy focused server/browser/transport checks pass.

Mobile initial source candidate f2ba9ebe received REJECT for continuation ownership,
playback fencing, interrupted-session shutdown, interrupted-note lease release,
and a configuration-test harness failure. A bounded repair is in progress in the
separate mobile repository. Default-off source remains unactivated.

Next: independent delta reviews, supported isolated regression gate, source
publication/clean readback. Native SDK/Xcode/entitlement/device and actual provider
speech/latency acceptance remain outstanding; no release or acoustic pass claimed.
Raw receipts live outside the public source tree. A preliminary Dec 1 diagnostic
used unsupported Python 3.9 and unbuilt native dependencies; it is not release
proof. Dec 2 supported environment preparation passed with Python 3.13/Node 22.

Quail Voice Focus was researched at the user's request on Dec 2. It is a licensed
optional input enhancer, not a conversational replacement. No model/SDK dependency
or runtime activation is added by that research. Any future audio-quality trial
must preserve negations/quiet speech and respect its distribution/benchmark terms.
