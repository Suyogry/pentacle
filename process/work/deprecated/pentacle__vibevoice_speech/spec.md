---
id: spec_pentacle__vibevoice_speech
title: Portable local VibeVoice speech for the voice companion
type: spec
status: deprecated
canonical: false
created_at: '2026-12-02'
updated_at: '2026-12-06'
source_path: work/deprecated/pentacle__vibevoice_speech/spec.md
machine: local
owner: maintainer
tags: [pentacle, voice]
summary: Optional local speech synthesis with portable device selection and unchanged command authority.
related: [spec_pentacle__voice_companion, spec_pentacle__speech_routing]
---

# Goal and ownership

The user selects VibeVoice-Realtime-0.5B for conversation, retaining 1.5B as an
optional choice. Support configurable machines and operating systems rather than
assuming a particular GPU. This is the next wave under the active voice companion
goal. Lead owns implementation; independent spec and final QA remain mandatory.
No running installation, microphone, paid provider session or service is activated
by implementation or installation checks.

## Tracking

Intended and actual repository: Pentacle, authoritative origin
https://github.com/Suyogry/pentacle.git, isolated pentacle-voice-companion checkout,
branch feat/voice-companion. Baseline accepted source commit
1661d55ce286c84388fa38a9452abde28d481321; merge-base with origin/main
593909f923f8655eb6dbb99166cde1a8af06473a. Original main remains untouched.
Mobile source baseline 6d672bc08433ed2e4a93ed1058fd47f255a62565 in separate
pentacle-mobile/feat/voice-companion is source-reviewed, not SDK/device qualified.

## Diagnosis and dependencies

The accepted implementation negotiates phone/browser WebRTC directly with OpenAI
Realtime. It cannot substitute local TTS without changing the media path. Keep
the existing WebRTC client, audio lease, HTTP authentication and controller; add
one optional home media worker, with Node retaining conversation/tool authority.
VibeVoice is TTS only. OpenAI Realtime remains the initial ASR/conversation backend
in text-output mode; this is not a fully offline assistant and API access is still
required. Quail is not installed or included in this wave.

Official Microsoft source inspected at
16fb2cb1217c9934a886e1948ffb06120caa2df5. Realtime model revision
6bce5f06044837fe6d2c5d7a71a84f0416bd57e4. Its inference helper accepts a complete
tokenized text value and streams audio through audio_streamer; stop_check_fn is a
cooperative cancellation hook. It does not expose a proven live token-feed API.
Do not promise token-by-token text input or a vendor latency on arbitrary hardware.
Stock voice caches use weights_only loading plus the two vendor allowlisted cache
types, a pinned official voice digest and no untrusted custom pickle loading.

Microsoft currently disables the original 1.5B TTS inference distribution. Preserve
1.5B as an explicit external local synthesis service option using the same bounded
PCM synthesis contract, with no automatic legacy code installation, third-party
fork, model substitution or claim that an untested runtime is supported. Its
selection requires a separately installed compatible service and a successful
readiness synthesis; unavailable means unavailable. Built-in 0.5B is the initially
qualified runtime. Record this limitation prominently in setup and status.

## Contract

1. Feature stays default off. Existing OpenAI audio path remains available through
   explicit configuration. New local TTS mode requires a configured authenticated
   loopback worker, key, resident model and readiness checks. Never silently fall
   back between models, hardware or cloud audio. Existing daemon execution rights,
   canonical stream identity, final-ASR commit boundary, receipt reconciliation,
   tool admission, idempotency and lifecycle consent remain unchanged.
2. Worker is an optional Python service outside the Node dependency/install path.
   It owns aiortc peer connections and one resident synthesis subprocess. Node
   owns a primary OpenAI Realtime WebSocket with output_modalities text. Incoming
   WebRTC audio becomes mono PCM16 at 24 kHz and travels only on the authenticated
   worker control channel to Node, which appends it to Realtime. No browser/native
   data-channel input can create responses, call tools, supply synthesis text or
   configure either service. Client input messages are discarded.
3. Existing HTTP /api/voice/v1 auth, Host/Origin checks, Start/End/Stop and session
   ownership stay authoritative. Worker binds a literal loopback address, checks
   exact Host and private Bearer credential on every HTTP/WS request, rejects
   Origin headers and redirects, and has no wildcard CORS. Node accepts only a
   configured literal loopback URL and fixed worker routes. Secrets and API keys
   never enter client SDP, events, logs or provider errors. Worker call IDs are
   generated server-side and owned. No arbitrary URLs, shell or file operations.
4. Node sends only completed, bounded assistant text for synthesis, correlated to
   the admitted response ID and playback epoch. Tool-bearing output is processed
   through the existing controller; never synthesize tool arguments or raw JSON.
   Worker emits normalized playback events on the existing oai-events channel
   after Node validation. It sends response.created metadata for playback fencing.
   Late text/chunks/completion cannot revive a stopped or superseded utterance.
   Speech-start and Stop clear queued audio and cancel owned generation; work
   continues. New genuine user speech permits a fresh response only through the
   existing controller. Close/control loss closes the peer and synthesis promptly.
5. Output text is NOT an output-audio transcript. For spoken decisions, Node marks
   that exact response as requiring verified readback. Buffer its bounded audio,
   independently transcribe that generated audio through the fixed provider
   transcription endpoint, and compare with the canonical spoken_prompt using
   the existing normalization preserving negation, case, numbers and operators.
   Never send generated audio into the user-input stream or infer operator input
   from it. Play and arm only after this comparison succeeds and the utterance
   finishes transmitting without interruption. Failure/timeout/mismatch leaves
   the decision unarmed and gives an actionable phone fallback; no automatic
   paid retry. The existing later-turn, digest, expiry and one-use checks remain.
   Readback verification adds one disclosed API transcription per such decision.
   Verification is bounded to 10 seconds; held audio expires after 12 seconds.
   Release requires the known playback duration to fit inside the decision's
   original remaining expiry, otherwise cancel/erase and require phone fallback.
   Playout completion is a transport admission fence, not proof of human hearing.
6. Bound resources: at most two calls, one synthesis at a time, no unbounded audio,
   text, socket or generation queue. Maximum synthesis text 1600 characters,
   generated audio 40 seconds, input backlog 1 second, output backlog 2 seconds
   for streamed replies (readback buffer max 40 seconds), generation deadline
   45 seconds, control silence 5 seconds, call setup 20 seconds. Reject overload
   without automatic generation retry. Cooperative cancel first; after two seconds
   kill only the owned synthesis child if necessary, mark worker unready and
   require explicit operator restart. Session/control TTLs remain enforced by Node.
   Unexpected model, media or control errors fail closed with redacted reasons.
7. Device auto selects available CUDA, then MPS, then CPU; an explicit unavailable
   device fails instead of falling back. CPU/MPS use float32/SDPA. CUDA uses SDPA
   and a supported dtype; optional flash attention is never a base dependency.
   Readiness reports selected engine/device, load state and measured synthetic
   first-chunk latency/real-time factor. Ready is not a claim of real-time speed.
   Separate capability from a measured performance warning. No assumption of
   equal latency across Linux, macOS or Windows. Downloads are an explicit setup
   action, pinned to source/model/voice revisions, stored outside the checkout;
   normal startup uses local files and cannot download or execute remote code.
8. Tailscale/private-network WebRTC uses host ICE candidates, no public relay or
   new public listener. Document routable ICE candidate/interface prerequisites
   and report connection failures. Do not claim universal NAT/CarPlay reachability
   from a loopback fixture. Existing clients need no separate audio player.

## Acceptance and validation

Before implementation: independent review of this spec and the cross-service
protocol. First reproduce that selecting local speech on baseline is unsupported.
Use real local HTTP/WS and aiortc peers with injected deterministic synthesis and
conversation adapters, exercising actual media and wire framing, not only mocks
of helper functions. Negative controls: auth/Host/Origin refusal before effects;
wrong call/epoch; spoofed client commands; stale frames after Stop; barge-in during
synthesis/readback; duplicate completion; buffer overflow; control disconnect;
hung child cancellation; missing model/device; unavailable 1.5B service; ASR
verification mismatch/negation/timeout; no user-input injection from synthesized
audio; repeated barge-in at unchanged controller playback epoch; stalled streamer
consumer; native/browser playback fence interoperability. Validate resource cleanup.

Run actual local 0.5B synthetic-text synthesis in an isolated Python environment
if machine capacity permits; no microphone or paid API is needed for that check.
Capture pinned dependency identities and private metrics; do not label synthetic
speech as real conversational accuracy. Exercise disabled/default mode and build
regressions; run the required supported final npm gate on the final candidate.
Independent final QA includes worker/adapter/controller/client boundary and cold
setup documentation. Record OS/device matrix cells actually tested; untested
Windows/CUDA/MPS combinations remain unqualified, not automatically supported.
Full conversation API credentials, native SDK/device/CarPlay entitlement and live
acoustic/noisy-car acceptance remain prerequisites of the active parent work.

## Disposition

Deprecated on 2026-12-06; successor spec_pentacle__speech_routing. The user chose
local-first STT and TTS on a separately operated service with cloud fallback, and
the accepted routing spec retires home-host VibeVoice inference. Its Wave 1
replaced this item's combined Realtime/local-synthesis path in place on
feat/voice-companion: worker.py became media-only and engine.py, external.py,
prepare_assets.py, smoke.py, the 1.5B adapter and docs/local_speech.md were removed
with their tests. b138e12bf3b35bafed10fd5932357b77a0d200a4 is the rollback commit
and remains the last candidate of this item.

Accepted evidence keeps its original bounds: spec QA (Dec 2), source review
accepting the b138e12b repair (Dec 3) and the supported npm gate on b138e12b.
Real MPS synthesis measurements describe VibeVoice itself and may inform the
user's separate Mac service; they do not qualify any Pentacle route. Not shipped,
never pushed or activated. Live/native acceptance stays in the parent item.

Retrospective: the combined design coupled recognition, conversation and
synthesis to one provider session, which made a local/cloud split a rewrite
rather than a configuration change. Separate capabilities from the start.
