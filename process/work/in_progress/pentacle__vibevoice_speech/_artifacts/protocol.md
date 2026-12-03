# Local speech worker protocol 1 (review draft)

Only the Node voice adapter talks to this loopback service. A private random
Bearer token, exact configured Host, absent Origin, fixed paths and bounded JSON
are mandatory for HTTP and WebSocket alike. Unknown fields/messages fail closed.
No provider or browser can choose a URL, model path, credential or filesystem path.

## Lifecycle

* `GET /v1/health`: ready, engine, model, device, reason and measured warmup metrics;
  never transcripts, credentials or server paths. No model loading as a side effect.
* `POST /v1/calls` with `{call_id:UUID}` reserves one call for at most 20 seconds.
  Node generates/persists that ID before the request. Duplicate IDs are refused.
* `WS /v1/calls/{call_id}/control`: one owner connection. It must attach within
  five seconds of reservation. Ping/pong heartbeat at one-second intervals; a
  five-second missing control heartbeat closes the call. No reconnect/resume.
* `POST /v1/calls/{call_id}/offer` with `{sdp:string}` negotiates a single WebRTC
  audio peer with an answer `{sdp:string}`. Maximum SDP 65536 bytes, 20-second
  deadline. The control channel must already be attached. No video or extra peer.
* `POST /v1/calls/{call_id}/close` with `{}` closes owned resources; unknown ID
  returns 404, which Node treats as already closed. No automatic call recreation.

Node uses a `local_` prefix plus UUID for the durable provider call ID so recovery
can route hangup to the right provider even after an explicit config change.
The raw UUID is the only ID accepted on worker routes. Provider credentials remain
Node-only. A failed reservation/offer/control connection cleans up its known call.

## Control channel

Versioned JSON envelopes have `type`, `call_id` and only the fields listed below.
Maximum message 128 KiB. PCM payload is base64 little-endian signed16 mono 24000Hz.
Input frames at most 100 ms; one-second backlog is terminal, not silently dropped.
WebSocket library buffered bytes and outgoing queue sizes are bounded. No audio
is logged or retained outside a pending readback verification buffer.

`epoch` always means the controller playback epoch. `media_generation` is a
separate per-call integer, initialized to zero and incremented by Node on EVERY
cancel, including repeated barge-ins within the same playback epoch. All speak,
release, audio and playback messages carry both fields. Worker admits only the
current media_generation and epoch; no chunk can identify itself by epoch alone.

Worker to Node:

* `input_audio {audio}`: actual incoming peer microphone audio only. Never TTS.
* `playback_started {utterance_id,response_id,epoch,media_generation}`
* `playback_finished {utterance_id,response_id,epoch,media_generation}`: last packet transmitted,
  still subject to interruption/cancel fencing. Not proof of listener hearing.
* `playback_cleared {epoch,media_generation}`: acknowledgement of the current cancel.
* `readback_audio {utterance_id,response_id,epoch,media_generation,audio,final}`: buffered generated
  speech in bounded chunks, never fed into the user-input provider connection.
  Cumulative maximum 40 seconds; final triggers one independent transcription.
* `fault {code}`: allowlisted redacted code, terminal for media/model/control faults.

Node to worker:

* `event {event}`: only allowlisted passive client events such as session.updated,
  finalized user transcription, response.created metadata and display reply text.
  Never tool arguments, provider keys or raw provider errors. The worker sends
  these on the existing `oai-events` data channel; inbound client messages are
  ignored. Data-channel close ends the call, including pending synthesis.
* `speak {utterance_id,response_id,epoch,media_generation,text,verify_readback}`: admitted completed
  text reply, max1600 chars. Worker refuses reused IDs, old epochs, multiple active
  utterances for one call or a busy resident model. At most one pending utterance
  per call and two total across calls; no implicit retry. Normal replies stream;
  verified readbacks are held locally and exported via readback_audio first.
* `release_readback {utterance_id,response_id,epoch,media_generation}`: after Node independently
  matches output ASR against exact canonical spoken_prompt. A mismatch/timeout
  instead cancels the utterance. Only a matching held utterance can be released.
  Node verification has a 10-second total HTTP/body deadline, no automatic retry.
  Worker held samples expire and are erased 12 seconds after final synthesis,
  even while control heartbeat remains healthy. A late release cannot revive them.
  Node also checks that the pending decision is still current and that playback's
  known duration plus one second fits within its remaining original expiry;
  otherwise it cancels and gives the phone fallback without arming the decision.
* `cancel {epoch,media_generation}`: strictly increases the media generation fence,
  removes queued samples and held readbacks and cooperatively stops synthesis.
  Late child chunks must carry the exact utterance/generation identity to be
  admitted. Barge-in clears audio before processing new input authority. Local
  media generation is distinct from the controller's playback epoch: a cancel
  invalidates old utterances even when the next reply uses the same playback epoch.
  Lower/duplicate generations cannot clear a newer utterance; an acknowledged
  repeated control is idempotent and never replays or restarts synthesis.

The adapter tracks response.create event ID/turn/epoch before sending it to the
provider. It forwards response.created to the controller first: a controller
cancel takes effect before any text can be synthesized. A provider response.done
must be completed, current, admitted and text-only to produce speech. Tool calls
are handled exclusively by the existing controller and are never playback text.
Provider speech_started cancels output immediately. Node's Stop Speaking cancels
output and forwards the authoritative playback epoch; a subsequent response must
still pass the existing new-speech quiet barrier. Worker completion is accepted
only for the current utterance. Output script is displayed as text with provenance;
only independently verified generated-audio ASR can satisfy readback evidence.

## Model process

Spawn one owned inference child (portable multiprocessing spawn), keeping WebRTC
and the event loop responsive. Model loads once from a pinned local snapshot;
the parent admits speech only after child readiness and a successful warmup.
Use a bounded custom streamer and bounded IPC queue carrying utterance/generation IDs, PCM chunks and fixed
status codes; do not use the vendor's unbounded AudioStreamer queues. Cancellation
sets a per-generation shared event. Queue pressure or
45-second generation deadline cancels. A two-second unresponsive cancel terminates
only that child, marks service unready and closes its calls; no automatic reload.
Explicit service restart is required. Graceful shutdown closes peers/control and
joins/terminates owned children; no global process killing or service restarts.

## Optional external 1.5B synthesis service

This is an integration contract, not a bundled or qualified 1.5B inference runtime.
An operator-supplied service must implement the following protocol. The worker
uses a separately configured private credential and literal loopback base URL,
fixed paths, exact Host and no Origin/redirects; no client can override either.
The existing 0.5B process is not started when external 1.5B is explicitly selected.

* `GET /v1/synthesis/health` returns `{protocol:1,ready:boolean,
  model:"microsoft/VibeVoice-1.5B",revision:string,sample_rate:24000}`. Wrong model,
  revision or format is unready; require an operator-pinned revision.
* `WS /v1/synthesis` accepts one utterance per connection. Client sends
  `{type:"synthesize",utterance_id:UUID,text:string}`. Service sends
  `{type:"audio",utterance_id:UUID,audio:base64PCM16}` chunks and then
  `{type:"finished",utterance_id:UUID}`. Unknown/duplicate/out-of-order IDs, empty
  output, invalid PCM or excess text/audio/queue/time limits terminate the attempt.
* Client `{type:"cancel",utterance_id:UUID}` must receive
  `{type:"cancelled",utterance_id:UUID}` within two seconds and no later audio.
  Closing the connection also cancels its generation. If cancellation is not
  confirmed, close it, mark external synthesis unready and close owned media calls.
  Never kill or restart the external service, and never retry generation silently.
* Successful initial synthetic warmup verifies protocol/audio flow; live fidelity,
  performance and cancellation need independent runtime qualification. A protocol
  fixture alone does not qualify a third-party 1.5B implementation. The worker
  never imports arbitrary service code or downloads legacy runtime code.

One synthesis admission semaphore covers either backend, with identical response
and playback fencing. The worker cannot claim health ready from a successful TCP
connection alone. Node continues to verify permission readbacks independently.
