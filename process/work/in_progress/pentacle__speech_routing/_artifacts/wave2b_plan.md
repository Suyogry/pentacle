# Wave 2b execution packet: Realtime WebSocket speech routes

Scope: the `openai-realtime-ws` half of Wave 2 in [spec.md](../spec.md). The
spec section "Conversational experience → Speech protocols and providers", the
[Mac contract](mac_service_contract.md) and the accepted
[Wave 2a packet](wave2a_plan.md) are normative; this packet fixes the
implementation shape, the bounds left open and the test plan. Everything in the
2a packet (configuration rules, transport policy, readiness, router, status)
applies unchanged unless this packet says otherwise. Revision 2 answers the
independent review of revision 1 (REJECT: B1-B3, advisories 1-10); the
changes are listed in section 8. Emotion, Test voice,
capability probing, wording and the fallback clip stay in Wave 3; UI in 4; live
runs in 5.

Baseline: feat/voice-companion at 877f485f (Wave 2a accepted at ff7f0a21, plus
the startup fix 877f485f: a voice configuration error disables voice instead of
stopping the web host).

## 1. Configuration

`protocol` may now be `openai-realtime-ws` for any profile (local or cloud, STT
or TTS). Every other 2a rule is unchanged: `base_url` is still
`https://<host>[:port]/v1`; the socket URL is derived, never configured:
- TTS: `wss://<host>[:port]/v1/realtime?model=<model>`
- STT: `wss://<host>[:port]/v1/realtime?intent=transcription`

No new profile keys. Unknown protocols stay `voice_speech_profile_invalid`;
`voice_speech_protocol_unsupported` is retired with its test.

## 2. Transport (`Transport.socket`)

`transport.socket(profile, url, { headers, signal, maxPayload })` opens one
WebSocket with the `ws` package (already a runtime dependency; no new package):
- URL must be `wss:` with the profile's host and port (`voice_speech_origin_refused`).
- The same address policy as `request`: every resolved address admitted, the
  validated list pinned through `lookup`, SNI and certificate verification on
  the approved name, per-profile CA, no proxy (`ws` builds its own request; no
  agent is shared), `perMessageDeflate: false`, `followRedirects: false`.
- Headers (including `Authorization`) are written only after TLS verification,
  as with HTTPS.
- Any upgrade answer other than 101: a 3xx is `protocol`/
  `voice_speech_redirect_refused`; otherwise the bounded (4KiB) body and status
  are classified with the profile's error dialect exactly as an HTTP error.
- Handshake deadline: the attempt's first-byte deadline.
- `maxPayload` 256KiB: a larger inbound message is `protocol`/
  `voice_speech_message_limit`.
Returns the open socket; the adapter owns closing it.

## 3. Realtime adapter (`server/speech/realtime.js`)

`RealtimeSpeech` has the `OpenAISpeech` interface (`transcribe`,
`synthesize`), serves one profile, makes one socket per attempt and never
retries. Credentials come from `credentialFor` at use time.

Event bookkeeping, both capabilities:
- Inbound text frames must be JSON objects with a string `type`; binary
  frames and invalid JSON count as unrecognised.
- Unrecognised event types: at most 64 events and 64KiB in total per attempt,
  otherwise `protocol`/`voice_speech_event_flood`.
- Total inbound bytes per attempt: TTS 4MiB, STT 1MiB
  (`voice_speech_message_limit`).
- Error codes from `error` events, failed responses and failed transcriptions
  use the precedence of `contract.js classify`: `policy_refusal` →
  `policy_refusal`; `insufficient_quota`/`quota_exceeded` → `quota`;
  `invalid_request_error`/`audio_too_large`/`unsupported_format` → `input`;
  `rate_limit_exceeded`/`overloaded` → `busy`; `model_loading`,
  `model_unavailable`, `service_unavailable`, `server_error` → `unavailable`;
  anything else, including no code, → `protocol`. There is no `unavailable`
  default, so a refusal or input error never hops to another provider.
- Socket closed before success → `transport`.
- Deadlines reuse the 2a watchdog (first byte = first audio delta for TTS,
  stall between deltas, attempt total; STT a single timeout).
- Cancellation (caller abort or deadline): send `response.cancel` if a
  response is in progress, then close; terminate the socket if the close is not
  complete within 2s. All listeners are removed first, so events after cancel
  are discarded with the socket. A caller abort is `voice_speech_cancelled`.

TTS:
1. `session.update` `{type:"realtime", output_modalities:["audio"], tools:[],
   tool_choice:"none", instructions:<fixed instruction to read the user text
   aloud exactly as written>, audio:{output:{voice, format:{type:"audio/pcm",
   rate:24000}}}}`.
2. One `conversation.item.create` user message with one `input_text` part.
3. One `response.create`.
Recognised events: `session.created`, `session.updated`,
`conversation.item.added`, `conversation.item.done`, `conversation.item.created`,
`response.created`, `response.output_item.added`, `response.content_part.added`,
`response.output_audio.delta`, `response.output_audio.done`,
`response.output_audio_transcript.delta`, `response.output_audio_transcript.done`,
`response.content_part.done`, `response.output_item.done`, `response.done`,
`rate_limits.updated`, `error`.
Protocol failures: any event whose type contains `function_call` or
`output_text`; an output item whose type is not `message`; a second output item
or a content part that is not `audio`; audio events naming another response;
invalid base64 or an odd byte count in a delta; decoded audio over 40s.
Success: `response.done` with status `completed` after
`response.output_audio.done`, with a transcript (from `.done` or the
accumulated deltas). Other `response.done` statuses: `failed` is classified by
its `status_details.error.code` as above; `cancelled` or
`incomplete` is `transport`.

Verbatim: playback may start before success only when the profile is local,
its current good readiness record declares `verbatim_tts: true`, and its valid
receipt records `verbatim_tts: true` (the contract suite checked it). In that
mode audio is yielded as it arrives, and a transcript that does not equal the
input after `normalizeReadback` is still a terminal
`protocol`/`voice_speech_transcript_mismatch` failure: the Speaker fences
queued audio and the reply fails; there is no cloud restart. Otherwise (all
cloud profiles and undeclared local ones) audio is held until success and a
matching transcript, and then yielded; a missing or mismatched transcript
yields zero frames. Held audio counts toward a host-wide 16MiB raw-audio budget
shared by all attempts (`voice_speech_buffer_limit`, protocol) as well as the
40s per-attempt limit; it is released only after the last held chunk is handed
on. The receipt's `verbatim_tts` is read once when the router is built, like
the static receipt gate. Accumulated transcript text is capped at 8000
characters.

Sockets: every exit (success, failure, cancel) removes listeners, closes and
terminates after 2s. A WebSocket max-payload error is
`protocol`/`voice_speech_message_limit`. The handshake counts inside the TTS
first-byte deadline or the STT timeout. No `Origin` header is ever sent.
Readback verification uses its own fresh STT socket (one socket per attempt).

STT:
1. `session.update` `{type:"transcription", audio:{input:{format:{type:
   "audio/pcm", rate:24000}, transcription:{model}, turn_detection:null}}}`;
   wait for `session.updated`.
2. The whole utterance as `input_audio_buffer.append` messages of at most 2s
   (96000 bytes PCM) each, then one `input_audio_buffer.commit`.
3. `input_audio_buffer.committed` records the item ID; only
   `conversation.item.input_audio_transcription.completed` for that ID is the
   final. Deltas are ignored. A completion for another ID is `protocol`;
   `.failed` for that ID is classified by its error code as above. Over 8000 characters is `protocol`; empty text is `empty`.
Recognised events: `session.created`, `session.updated`,
`input_audio_buffer.committed`, `conversation.item.added`,
`conversation.item.done`, `conversation.item.created`,
`conversation.item.input_audio_transcription.delta`, `.completed`, `.failed`,
`rate_limits.updated`, `error`.

## 4. Readiness, receipts and routing

- Readiness probes stay HTTP (`GET /health/ready/<capability>`). A local
  Realtime profile's ready record must also declare `protocols` containing
  `openai-realtime-ws`; otherwise the probe is `setup`.
- Receipts gain `protocol`. A receipt without it means `openai-http` (the
  receipts the user already has). A receipt qualifies a profile only for its
  own protocol. A WS TTS receipt also records `verbatim_tts` as checked.
- The router builds the adapter by protocol; routing, fallback, quota,
  readiness feedback and status are unchanged. Status `local` and `cloud`
  views add `protocol`.

## 5. Simulator and contract suite

`test/support/speech_simulator.js` serves the Realtime schema on the same
HTTPS server (upgrade on `/v1/realtime`, same auth, Host and Origin rules as the
Mac service), with switchable faults: upgrade status, redirect, oversize
message, unknown-event flood, function-call event, text output, paraphrased
transcript, wrong item ID, `error` event, `response.done` failed/incomplete,
close mid-stream, stall, late events after cancel, `verbatim_tts` declaration
on/off.

`scripts/speech_contract_check.js` checks a Realtime profile with six bounded
checks: health and health unauthenticated (HTTP), then socket attempts: valid
(a real synthesis in held mode whose transcript equals the input, or a
transcription), wrong credential (upgrade 401), invalid input (refused by an
`error` event), browser Origin refused (upgrade refused), and for TTS a cancel
during synthesis (`response.done` cancelled within 2s). The receipt records
`protocol` and, for TTS, `verbatim_tts: true`.

## 6. Acceptance

New suites `test/speech_realtime.test.js` and router/companion fixtures:
1. Transport: no credential reaches a denied peer or another origin; private
   address refused for cloud; redirect refused; non-101 classified per dialect.
2. TTS verbatim local: progressive frames; transcript mismatch after audio →
   terminal failure, Speaker fences queued audio, one generation only, no
   cloud restart.
3. TTS hold (cloud, or local without the declaration): a paraphrased
   transcript sends zero frames; a matching one plays all frames.
4. Function-call or text-output event, oversize message, unknown-event flood
   (65 events or >64KiB), invalid base64 → `protocol`, socket closed. Held
   audio over the shared budget fails with zero frames. Ambient proxies
   (`NODE_USE_ENV_PROXY`, `HTTPS_PROXY`) are never used for sockets.
5. Cancel: `response.cancel` sent, socket closed within 2s, late events
   discarded, not counted as a local failure.
6. STT: one winning final for the committed item; deltas ignored; another
   item's completion rejected; empty → `empty`, no fallback.
7. Router: four route combinations with WS on one or both sides; fallback
   from a local WS failure to cloud HTTP once; bounded calls.
8. Companion authority chain (Wave 1 replay) with both local capabilities on
   Realtime: one controller effect; none after failover.
9. Contract check against the simulator passes; each fault fails its check.
10. Real worker run in a `local-ws` mode: the Node controller and the real
    media worker complete one turn over WebRTC with both routes local over
    Realtime; one local STT, at least one local TTS, zero cloud speech.
Negative controls: each new guard is removed in turn and its fixture must fail
(recorded in the private evidence bundle, `wave2b-negative-controls.log`). Gates: supported npm-test and
web-gate on the final candidate; independent implementation review before push.

## 7. Out of scope

Realtime `session.created` discovery, emotion and instructions templates
(Wave 3); vendor extension events (none used); provider endpointing (never).

## 8. Revision 2 changes (review of revision 1)

- B1: error codes classified with the `classify` precedence, no `unavailable`
  default (section 3).
- B2: a verbatim mismatch after audio is terminal; acceptance item 2 tests the
  fence and the absence of a cloud restart.
- B3: held audio counts toward a host-wide 16MiB budget, with a fixture.
- Advisories applied: part types (`content_part` type `audio` only; item
  contents are not checked), proxy and no-Origin fixtures, close/terminate on
  every exit, receipt-recorded verbatim, handshake inside the attempt
  deadline, cancel check in the contract suite, transcript cap, defined
  worker run, explicit max-payload class, fresh readback socket.

Delta review of revision 2: ACCEPT WITH ADVISORIES; held-budget release moved
after hand-off, receipt read time stated, truncated deltas fail as a mismatch
(accepted as is).
