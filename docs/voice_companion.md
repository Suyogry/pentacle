# Optional conversational voice companion

The voice companion is a separate conversational model attached to your existing
persistent assistant. It can submit spoken tasks, read agent status, explain
results, hold side conversations, and relay answers to ordinary pending questions.
The persistent assistant still owns execution, delegation and task policy. Existing
authorized work does not gain additional per-tool confirmation prompts.

This feature is **off by default**. Source and fixture validation are separate
from a live voice or CarPlay qualification. See the acceptance boundary below.

## What runs where

The iPhone or browser exchanges live audio with OpenAI over WebRTC. The existing
Pentacle web host keeps the API key, owns the authenticated provider sideband,
tracks voice conversations in a private SQLite journal, and uses its existing
authenticated daemon connection. A native iPhone client connects to that same
web host over private HTTPS, for example through Tailscale Serve. No room-mic
service or new public daemon listener is needed.

The initial provider is OpenAI Realtime (`gpt-realtime-2.1` by default). GPT-Live
was evaluated, but its transcript fragments do not provide the same finalized
input-item boundary. Realtime's committed audio and finalized ASR events let the
server bind an instruction to an exact user turn. This improves admission; speech
recognition and semantic turn detection remain probabilistic and need live testing.

Audio is processed by OpenAI and incurs API usage charges. A signed-in Codex or
Claude CLI does not provide the voice service's API credential. Eligible ChatGPT
Pro/Business plans may have API credits that must first be activated for an API
organization; model/project access still applies. See [API credit benefits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits).

## Server setup

Requires Node **22.13+**, the existing authenticated web host and daemon, an enabled
canonical assistant composite, and an OpenAI project key with access to the selected
Realtime and transcription models. The optional journal uses Node's built-in
`node:sqlite`; Node 22 may print its experimental warning. No npm runtime package
is added. The ordinary host's existing Node support is unaffected while voice is off.

Create a dedicated private state directory and a private key file outside the
checkout. Enter the key with a private editor or secret manager rather than in
shell history. The file must be an owner-owned regular file, mode `0600`, with no
symlink and a single nonempty value. Do not commit it.

Set these in the environment that **actually launches the web host**:

```sh
export PENTACLE_VOICE_ENABLED=1
export PENTACLE_VOICE_ORIGIN=https://home.example-tailnet.ts.net
export PENTACLE_VOICE_ASSISTANT_STREAM=home:assistant
export PENTACLE_VOICE_STATE_DIR="$HOME/.local/state/pentacle-voice"
export PENTACLE_VOICE_OPENAI_KEY_FILE="$HOME/.config/pentacle-voice/openai.key"
```

Replace the origin and stream with your actual values. The origin must be a bare
HTTPS origin without a trailing slash; HTTP is admitted only for a literal
loopback/localhost development origin. `OPENAI_API_KEY` in the server environment
is an alternative; the private file takes precedence. `PENTACLE_VOICE_MODEL` may
select another available `gpt-realtime*` model. Input transcription is configured
as `gpt-4o-transcribe`; account access to both models must be verified live.

The state directory must be private (`0700`) and outside the source checkout.
Start only one voice-enabled web host against it. For a Tailscale installation,
use the existing web host's `--auth tailscale`, exact login allowlist and canonical
`--origin` configuration. The proxy must preserve the canonical Host header.
Tailscale Serve is private; Funnel is not part of this setup. For token mode,
start with the existing `--token-file` web login. Voice refuses unauthenticated
loopback mode too. The daemon credential remains a distinct server-side credential.

After starting that host, sign in and select **Settings → Voice companion → Talk
to Pentacle**, or open `/voice/`. Checking setup never records audio or starts a
paid provider session. Select **Start conversation** explicitly. The browser
requires HTTPS or localhost and microphone permission.

For native iPhone setup, use the matching Pentacle Mobile voice-companion build.
Enter this **web host's** HTTPS origin and web-login token in the native voice
settings, or choose Tailscale identity mode. This is not the daemon's enrollment
credential. The native client stores its voice setup in the device Keychain and
never receives the OpenAI key. Native CarPlay requires the separate iOS build,
entitlement and qualification described in the mobile repository's voice guide.

## Conversation and task behavior

The server disables automatic provider responses. It waits for both
`input_audio_buffer.committed` and
`conversation.item.input_audio_transcription.completed` for the same audio item.
Only then does it create a correlated model response. Partial transcripts,
assistant speech, invented tool arguments and uncorrelated responses cannot
become task instructions. Missing/failed ASR asks for repetition. A new speech
start invalidates older, undispatched calls; pending speech and its correction
are retained together. A correction after dispatch is a new instruction, not an
automatic undo of work already accepted.

The companion forwards the original finalized words, including restrictions and
negations, through canonical assistant intake. Stable message/request identities
are written before dispatch. Follow-ups use a task reference constrained to this
operator's voice conversation. General discussion stays with the voice companion.
Each tool call returns promptly while the daemon and workers continue independently.

An uncertain send is checked using the original daemon receipt. Absence of a
receipt never authorizes automatic resubmission. Typed, correlated canonical
assistant publications supply result updates; raw terminal output is not read
aloud. `accepted`, `acknowledged`, `reply_received`, and `outcome_reported` remain
different states. A spoken acknowledgment does not prove task completion.

**Mute** stops microphone transmission. **Stop speaking** cancels current voice
output, keeping accepted agent work running. **End conversation** releases the
voice session and microphone, also keeping that work running. Task cancellation
is an explicit request to the persistent assistant and needs its real outcome.

Browser navigation/backgrounding stops capture. Native background/CarPlay behavior
belongs to the native session owner. Reconnection never silently restarts capture.
Conversation text and task references can be restored after an explicit new start;
historical commands are not replayed. Provider delivery is distinct from audio
playout; this implementation does not claim proof that a person heard a result.

## Spoken decisions

The companion can list ordinary open operator questions and present one at a time.
The server binds its immutable question material, producer, digest and expiry to
that voice session. It defines an exact spoken prompt and requires completed
provider playout plus a matching transcript. Normalization preserves negations,
numbers, signs and operators; substring matches and paraphrases cannot arm an
answer. Interrupted or
incomplete readback cannot arm an answer. A subsequent finalized operator turn
must answer within the 60-second window; vague/questioning answers are refused.
Complex questions whose full readback exceeds the voice bound require the phone.

Before applying an answer, the server rereads the current question. Changed,
closed, replaced or expired questions refuse. Composite questions use canonical
chat replies with `reply_to_question_id`; ordinary questions use `prompt.answer`.
An acknowledgment is issued only for the actual backend result. A reply cannot
be applied twice. Generic approval-like speech cannot bypass the bound-answer
path by calling the task-submit tool instead.

This answers existing task questions; it adds no generic shell or SQL approval
system. Signed lifecycle designation/revocation and biometric consent remain
unchanged. A trusted authenticated phone identifies the device/session, not the
speaker; voice recognition is not a biometric authentication method.

## Bounds, recovery and privacy

- All voice routes require authentication, exact Host and expected browser Origin.
  Native requests require the explicit native marker, no browser Origin or Fetch
  headers, and either the web token or verified proxy identity. The marker alone
  grants nothing. Every request, including status and close, is checked.
- Clients renew an authenticated control lease through session reads every two
  seconds. After 20 seconds without one, tool effects refuse; after 25 seconds,
  voice is closed. A separate cloud audio connection cannot indefinitely retain
  command access after the home-server connection fails.
- At most two active voice sessions per host and six starts per minute. Sessions
  have a 30-minute absolute limit and a five-minute activity limit. There is no
  automatic paid-session retry. Start, ICE, ASR, sideband and shutdown are bounded.
  Response creation has a ten-second acknowledgment bound; an acknowledged
  response has a 45-second completion bound. Rejected, failed or cancelled current
  turns are fenced without automatically regenerating inference or old commands.
  New corrective speech remains eligible as a new turn.
- Stop speaking returns a monotonic playback epoch. Clients stay locally quiet
  until the latest stop is acknowledged and a fresh response carries that epoch.
  Delayed old responses cannot undo the control, and queued notices wait for new
  speech. Overlapping client stop requests are serialized.
- A private `voice.sqlite` stores text, original request IDs, question bindings and
  receipts; it stores no audio or provider API key. SDP credentials are private
  while needed for idempotent setup and removed on close. Journal history has a
  rolling 30-day retention window, pruned at the next start, and a record ceiling.
- Closing voice hangs up the provider call. A host restart marks old sessions
  interrupted; the next explicit start first attempts to end known abandoned calls.
  An unconfirmed hangup is shown honestly rather than reported as successful.
- `owner.lock` prevents competing hosts. After a crash, inspect its recorded PID
  and confirm that owner is gone before removing this **voice-owned lock only**.
  Preserve `voice.sqlite` for receipts. Never remove a live owner's lock or edit
  the daemon database to recover voice.

To disable, remove `PENTACLE_VOICE_ENABLED` from the launch environment and restart
that web host normally. This removes the voice entry/routes and leaves ordinary
assistant, desktop, mobile recording, room-mic and execution policies unchanged.

## Validation and acceptance boundary

Run `node --test test/voice_companion_*.test.js` and the existing web-auth,
daemon-client and voice regressions. `node test/voice_companion_visual.cjs` checks
responsive browser assets with fixture API responses, no microphone or paid call.

Fixture tests cover actual loopback HTTP/WebSocket boundaries, finalized-input
ordering, correction/stale-call rejection, duplicate dispatch, receipt recovery,
question readback and expiry, authenticated ownership and resource cleanup.
They do not establish speech recognition quality, live provider schema/account
compatibility, native SDK compilation, latency or acoustic performance.

Before enabling for everyday use, qualify the live provider and signed native
build, locked-phone operation, Siri/calls/navigation interruptions, car routes,
wired/wireless CarPlay, cellular/Tailscale transitions and task accuracy. Compare
useful answer latency (not just acknowledgment), interrupted speech, false task
submission, preserved constraints, permission accuracy and session cost. Native
CarPlay needs Apple entitlement approval and full Xcode. Keep this optional while
those gates remain outstanding; source-only checks are not a CarPlay release.

Protocol references: [Realtime voice activity detection](https://developers.openai.com/api/docs/guides/realtime-vad),
[Realtime conversations](https://developers.openai.com/api/docs/guides/realtime-conversations),
[server-side controls](https://developers.openai.com/api/docs/guides/voice-server-controls?api=realtime).
# Local speech option

See [optional local VibeVoice speech](local_speech.md) for Realtime-0.5B synthesis,
portable device selection, measured readiness and the separate optional 1.5B
service contract. Recognition/conversation still use the configured cloud provider.
