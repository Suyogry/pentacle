# Mac speech service contract — version 1 planning draft

Owner split: the user supplies model inference; Pentacle supplies the home-server
client/router. This is a proposed interface, not an implemented service. Any OS
can implement it; Mac is the initial local deployment. No Pentacle daemon access,
agent tools, conversation LLM, WebRTC implementation or OpenAI credential is
required inside this service.

## Address, authentication and selection

Configure an operator-enrolled private HTTPS origin with API base `/v1`. Version1
uses direct HTTPS to that origin; ambient proxies, arbitrary tunnels and remote
plain HTTP are not supported. A Mac-side reverse proxy may terminate the enrolled
TLS identity and forward to an operator-owned loopback inference process. Every request, including health
and model discovery, requires `Authorization: Bearer <local-service-token>`.
Use a separate token from OpenAI. Check exact configured Host; browser Origin
headers are refused. Do not enable wildcard CORS or public unauthenticated access.
The service cannot return URLs that Pentacle will follow. No redirects are allowed.

STT and TTS can use the same origin/token or separately configured profiles.
They are separate capabilities with separate readiness, models and capacity.
Model/voice names are profile values, not hard-coded OpenAI names. An enabled
model is explicitly selected; do not silently substitute another model or voice.

## Required capability-scoped readiness

`GET /health/ready/stt` and `GET /health/ready/tts` use the SAME origin as the
corresponding API profile and that capability's credential. Each returns only its
authorized capability record (no aggregate record exposed through an STT-only token).
Separate tokens can coexist on one service; a combined token can be configured
for both, but both fixed health paths remain separate. Maximum JSON body16KiB.

Successful STT example (all numbers are illustrative, not measured promises):

```json
{
  "protocol": "pentacle-speech/1",
  "capability": "stt",
  "ready": true,
  "model": "local-stt",
  "revision": "operator-pinned-revision",
  "input_formats": ["wav-pcm16-mono-24000"],
  "max_audio_seconds": 60,
  "max_concurrent_requests": 1,
  "last_warmup_ms": 350
}
```

TTS response uses `capability:"tts"`, its model/revision, `voices:["default"]`,
`output_formats:["pcm16le-mono-24000"]`, `streaming_output:true`,
`max_concurrent_requests`, `last_warmup_first_byte_ms` and
`last_warmup_real_time_factor`. These are fields on the capability record, not a
second nested object. STT and TTS readiness are independent.

Optional capability fields (Pentacle extension; absent means unsupported):
`protocols` (subset of `["openai-http","openai-realtime-ws"]`, default
`["openai-http"]`), `incremental_text_input` and `verbatim_tts` (TTS), and
`emotion` for TTS: `{"mode":"instructions"|"styles"|"inline_tags"|"none",
"styles":[...],"tag_format":"...","intensity":{"min":0,"max":1}}` with at most
32 styles of at most 40 characters. A declared emotion record replaces
Pentacle's operator-triggered "Test voice" probe for that profile. The same
fields may be served at `GET /v1/capabilities` under the same origin, per-
capability credential and 16KiB limit as readiness; Pentacle reads it only at
profile setup, operator-started sessions or "Test voice", never on idle health.
STT engines without a network API (for example Moonshine in Pipecat) are wrapped
by this service behind the same endpoints.

For a reachable authenticated service with a missing/loading/busy capability,
return HTTP200 and `{"protocol":"pentacle-speech/1","capability":"tts",
"ready":false,"reason":"model_loading"}` (or `model_unavailable`/`overloaded`).
An absent/unknown health route is404, marking that profile unsupported/setup-needed;
it cannot disable another capability.401/403 are auth failures with the fixed codes
below. Do not omit a requested capability or return another role's data as success.
Malformed health, wrong identity/format/revision or a missing required ready field
never establishes readiness. No paths, secrets or transcripts in health/error data.

`ready:true` means loaded and usable, not only installed. Metrics describe a
completed local synthetic warmup; health requests never trigger inference or
model downloads. Pentacle also requires a model/revision qualification receipt
and configured expected_revision before automatic local selection. A revision
change requires new qualification; it is not silently accepted from this document.
The home probes at most every5s with a1s deadline; request failure/circuit recovery
and setup correction affect only the matching capability. No paid health probes.

`GET /v1/models` is optional discovery in the standard `data` array form. Listing
an ID does not prove that a model is loaded, correctly qualified or available.

## Speech-to-text

`POST /v1/audio/transcriptions`, multipart form:

| Field | Contract |
| --- | --- |
| `model` | Configured STT model ID, e.g. `local-stt` |
| `file` | Complete RIFF/WAV, PCM16 little-endian, mono, 24000Hz |
| `response_format` | `json` |
| `language` | Optional ISO language hint; omit for auto-detection |

Accept files up to 3MiB and 60 seconds. The service may internally resample for
its model. A successful response is `application/json` with `{"text":"..."}`;
`text` is the complete finalized transcript, bounded to8000 characters. Preserve
negations, numbers, proper names, constraints and corrections. Empty text is a
valid silence/no-transcription result, not permission or a task. Do not return a
summary, suggested command or inferred intent instead of the transcript. Optional
metadata is ignored unless separately negotiated; no universal confidence score
is assumed or invented.

Pentacle sends one completed utterance per request. It does not dispatch partial
results. The same endpoint is used in a **separate isolated request** to verify
generated approval-readback audio; no expected transcript/prompt is supplied to
that verification request. Generated audio never enters the operator-input path.

Version1 is completed-utterance transcription, not continuous incremental STT.
The phone/home audio connection remains streamed. A later optional streaming-STT
transport needs its own negotiated version, explicit final/commit semantics and
fallback equivalence tests; ordinary `stream:true` is not assumed to provide it.
Benchmark the version1 path before claiming conversational latency is acceptable.

## Text-to-speech

`POST /v1/audio/speech`, JSON request:

```json
{
  "model": "local-tts",
  "input": "The build finished. Two tests need attention.",
  "voice": "default",
  "response_format": "pcm"
}
```

The client profile supplies `voice`; `default` is an example local label. Accept
up to1600 characters. Normal requests are shorter completed sentence segments;
permission readbacks are whole immutable prompts and may not be split/reordered.
No script instructions, arbitrary paths, model downloads or tool calls are accepted.

Return a streamed raw mono PCM16 little-endian24000Hz body, `audio/pcm` or
`application/octet-stream`, matching the explicitly requested `pcm` format.
This is raw PCM, not WAV, MP3, base64 JSON or SSE. HTTP chunks have arbitrary
boundaries; Pentacle buffers a trailing byte until a complete16-bit sample exists.
A final odd byte, invalid negotiated format, zero-length output or audio over40s
is an error. If inference fails after headers/audio were sent, abort/reset the
HTTP transfer so the client sees an interrupted body. Do NOT turn a failed encoder
into a normal successful EOF: an even-byte short PCM stream alone cannot reveal
that internal truncation. Exercise this distinction in service conformance tests.
End of a successful body means synthesis finished; it is not proof
that the listener heard it. The server must emit audio progressively instead of
buffering the entire result before writing. Backpressure and output queues are
bounded; a stalled/disconnected consumer must not grow memory indefinitely.

## IDs, cancellation, overload and errors

Pentacle may send `X-Pentacle-Request-Id` (logical utterance/segment UUID) and
`X-Pentacle-Attempt-Id` (unique provider-attempt UUID). They are diagnostic and
cancellation correlations only, never instructions or authority. Mac may echo a
request ID; it must not accept new task commands through these fields. Pentacle
never assumes these headers create standard OpenAI API idempotency guarantees.

Closing/aborting an HTTP request cancels its owned inference. Release that job
within2s or mark the capability unready until the stuck job is stopped. Enforce
finite generation deadlines and advertised concurrency; return503/429 instead
of an unbounded queue. Pentacle fences late output even if remote cancellation
cannot be confirmed; it never kills or restarts the user's Mac process. Abort
must be tested during model work, upload and blocked output, not only while idle.

Use bounded OpenAI-shaped errors, maximum4KiB:
`{"error":{"code":"model_loading","message":"Model is not ready"}}`.
`message` is descriptive only; routing uses status plus stable code. Required
canonical codes and classification, in priority order:

| Status/code | Disposition |
| --- | --- |
| Any explicit `policy_refusal` | Terminal; never provider-hop to bypass refusal |
| 429 `quota_exceeded` or `insufficient_quota` | Terminal quota/budget exhaustion, no paid retry |
| 400/413/415/422 `invalid_request_error`, `audio_too_large`, `unsupported_format` | Terminal input error |
| 401 `authentication_error`,403 `permission_denied` | Profile setup-needed; separately authorized cloud fallback allowed |
| 429 `rate_limit_exceeded` or `overloaded` | Transient busy; one configured fallback allowed |
| 503 `model_loading`, `model_unavailable`, `overloaded` or `service_unavailable` | Transient unavailable; one configured fallback allowed |
| Connection failure/timeout/incomplete transfer | Transport failure; one configured fallback allowed |
| Complete but malformed success/error, unknown code/status pairing | Protocol failure/setup-needed; terminal for current logical request |

403 `policy_refusal` must NOT be treated as authentication failure.429 quota must
NOT be treated as transient busy. Classify explicit policy/quota before generic
status. Pentacle's OpenAI adapter maps OpenAI errors into these internal classes;
the Mac service uses the canonical codes above. Neither side silently retries
inference. Cloud failure is terminal for that logical request. Health404/401/malformed
responses disable only the affected local profile; valid cloud fallback can still
serve a new logical request under its own credentials and limits.

Do not log or persist raw audio/text by default. Protect configured credentials;
do not copy OpenAI credentials onto the Mac service. No public health endpoint,
credential-bearing redirects or credentials in URLs.

## Handoff acceptance

Pentacle will provide a standalone contract simulator and reusable client tests,
so home-server development can proceed before the user's models are ready. The
same tests must pass against the real Mac service before activation. Cover both
capabilities independently, exact formats/identity, cold/warm readiness, partial
chunks, cancellation, overload, auth, errors and service loss. When the service
declares `openai-realtime-ws`, the same suite covers that protocol: upgrade
refusal and redirect, oversize messages, unknown-event floods, late events after
cancel, transcript mismatch and function-call events. Test STT accuracy
on labelled speech separately: an API-compatible response is not evidence that
the model recognized the intended words. No actual Mac performance or continuous
streaming-STT support is claimed by this draft.

## Reference schemas

These standard endpoint shapes follow OpenAI's [file transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text)
and [speech synthesis guide](https://developers.openai.com/api/docs/guides/text-to-speech).
Readiness, the optional capability fields and diagnostic headers are Pentacle
extensions. The service may additionally offer the OpenAI Realtime WebSocket event
schema for speech output or transcription and declare it in `protocols`. It is
used only as a speech endpoint as defined in the spec's "Speech protocols and
providers": `wss` only, one socket per attempt, `tools:[]`, no turn detection,
single committed utterance for STT, verbatim output for TTS (progressive
playback only with `verbatim_tts:true`, otherwise held until the transcript matches), 256KiB message cap,
bounded unknown events, `response.done` completed as the only success and
`response.cancel` plus close releasing within 2s. The service never needs agent
tools or the conversation API; a function-call event on a speech socket is a
protocol failure.
