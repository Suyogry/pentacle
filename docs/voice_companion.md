# Optional conversational voice companion

The voice companion is a conversational layer attached to your existing
persistent assistant. It can submit spoken tasks, read agent status, explain
results, hold side conversations, and relay answers to ordinary pending questions.
The persistent assistant still owns execution, delegation and task policy. Existing
authorized work does not gain additional per-tool confirmation prompts.

This feature is **off by default**. Source and fixture validation are separate
from a live voice or CarPlay qualification. See the acceptance boundary below.

## What runs where

The phone or browser sends and receives audio over WebRTC with Pentacle's **home
server** only. On the home server:

| Part | Role |
| --- | --- |
| Media worker (`voice-worker/worker.py`) | Terminates WebRTC, detects where each utterance starts and ends (WebRTC VAD), and plays audio it is given. Runs no speech model and holds no credentials beyond its own loopback token. |
| Web host (Node) | Owns sessions, turn authority, the OpenAI API key, conversation state, task dispatch and receipts. |
| Speech-to-text | One completed utterance per request to OpenAI `/v1/audio/transcriptions`. |
| Conversation | OpenAI Responses API (`store: false`); Pentacle keeps the bounded history. |
| Text-to-speech | Streamed PCM from OpenAI `/v1/audio/speech`. |

Recognition, conversation and speech output are separately configured. Speech
services return audio or text only; they receive no task, daemon or tool authority.
A native iPhone client connects to the same web host over private HTTPS, for
example through Tailscale Serve. No room-mic service or public listener is needed.

Audio and text are processed by OpenAI and incur API usage charges. A signed-in
Codex or Claude CLI does not provide this API credential. Eligible ChatGPT
Pro/Business plans may have API credits that must first be activated for an API
organization; see [API credit benefits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits).
The speaking voice is AI-generated; the Voice page says so before you start.

A local-first option, where a separately operated speech service (for example on
a Mac) handles STT and TTS with automatic cloud fallback, is planned and not yet
implemented. Its interface contract is in
[the speech routing work item](../process/work/in_progress/pentacle__speech_routing/_artifacts/mac_service_contract.md).

## Server setup

Requires Node **22.13+**, the existing authenticated web host and daemon, an enabled
canonical assistant composite, Python **3.13** for the media worker, and an OpenAI
project key with access to the models you choose. The journal uses Node's built-in
`node:sqlite`; Node 22 may print its experimental warning. No npm runtime package
is added, and the ordinary host is unaffected while voice is off.

### Media worker

Install the worker into its own environment outside the checkout. It needs no
GPU, PyTorch or model downloads:

```sh
python3.13 -m venv "$HOME/.local/share/pentacle-voice-media/venv"
"$HOME/.local/share/pentacle-voice-media/venv/bin/python" -m pip install -r voice-worker/requirements.txt
```

Create a private worker token: an owner-owned regular file, mode `0600`, holding
one value of 32–256 characters from `A-Z a-z 0-9 _ -`. The worker and web host
both read it. Never paste it into a browser, client, repository or chat.

```sh
PENTACLE_SPEECH_TOKEN_FILE=<absolute-private-token-file> \
  "$HOME/.local/share/pentacle-voice-media/venv/bin/python" voice-worker/worker.py
```

The worker binds `127.0.0.1:7798` by default (`PENTACLE_SPEECH_BIND`,
`PENTACLE_SPEECH_PORT` override it; the bind address must be loopback). It
accepts only authenticated requests with its exact Host and no browser Origin.
Do not publish its port.

### Web host

Create a dedicated private state directory and a private OpenAI key file outside
the checkout (owner-owned, mode `0600`, no symlink, one value). Set these in the
environment that **actually launches the web host**:

```sh
export PENTACLE_VOICE_ENABLED=1
export PENTACLE_VOICE_ORIGIN=https://home.example-tailnet.ts.net
export PENTACLE_VOICE_ASSISTANT_STREAM=home:assistant
export PENTACLE_VOICE_STATE_DIR="$HOME/.local/state/pentacle-voice"
export PENTACLE_VOICE_OPENAI_KEY_FILE="$HOME/.config/pentacle-voice/openai.key"
export PENTACLE_VOICE_MEDIA_TOKEN_FILE=<same-private-token-file-as-the-worker>
export PENTACLE_VOICE_REASONING_MODEL=<responses-model>
export PENTACLE_VOICE_CLOUD_STT_MODEL=<transcription-model>
export PENTACLE_VOICE_CLOUD_TTS_MODEL=<speech-model>
export PENTACLE_VOICE_CLOUD_TTS_VOICE=<voice-name>
```

Replace every value with your own. No model or voice is chosen for you: a missing
one leaves Voice in setup with a message naming it. The origin must be a bare HTTPS
origin without a trailing slash; HTTP is admitted only for a literal loopback
development origin. `OPENAI_API_KEY` in the server environment is an alternative;
the private file takes precedence. `PENTACLE_VOICE_MEDIA_URL` changes the worker
address (default `http://127.0.0.1:7798`; loopback IP literals only). The reasoning
model must support Responses function calling; account access to each model is
verified only by a real request.

The state directory must be private (`0700`) and outside the source checkout.
Start only one voice-enabled web host against it. For a Tailscale installation,
use the existing web host's `--auth tailscale`, exact login allowlist and canonical
`--origin` configuration. The proxy must preserve the canonical Host header.
Tailscale Serve is private; Funnel is not part of this setup. For token mode,
start with the existing `--token-file` web login. Voice refuses unauthenticated
loopback mode too. Changing a shell variable does not reconfigure a running host.

After starting both, sign in and select **Settings → Voice companion → Talk to
Pentacle**, or open `/voice/`. Checking setup never records audio or makes a paid
request. Select **Start conversation** explicitly. The browser requires HTTPS or
localhost and microphone permission.

For native iPhone setup, use the matching Pentacle Mobile voice-companion build.
Enter this **web host's** HTTPS origin and web-login token in the native voice
settings, or choose Tailscale identity mode. The native client never receives the
OpenAI key. Native CarPlay requires the separate iOS build, entitlement and
qualification described in the mobile repository's voice guide.

## Conversation and task behavior

The media worker reports speech start, the utterance audio and speech end. Each
utterance gets a slot in a **turn group** the moment speech starts, before any
recognition result can return. A group commits only when every slot, in the order
spoken, has a complete non-empty final transcript, nobody is speaking, and a 250 ms
quiet grace has passed. Out-of-order results cannot release an earlier part.

If any part fails — recognition error, empty result after detected speech, capture
too long or too large — the **whole group** is discarded and you are asked to
repeat it. "Send it" followed by a failed "don't" never sends. New speech before a
task is dispatched extends the group and fences any reasoning already under way,
so a late correction is included in the one instruction that is sent. A
correction after dispatch is a new follow-up, not an undo.

Each committed group gets at most 6 reasoning rounds, 8 tool calls, 512 output
tokens per round, 64 KiB of context and 25 seconds (10 per round). Only a
completed response can reach a tool; failed, truncated or unsupported output
cannot. The server checks the group is still current after every wait and once
more, synchronously, immediately before any canonical send. At most one new task
is dispatched per group; a repeated call returns the recorded receipt.

The companion forwards the original finalized words, including restrictions and
negations, through canonical assistant intake with stable message/request IDs
written before dispatch. Follow-ups use a task reference constrained to this
operator's voice conversation. Receipt announcements ("Pentacle accepted the
request…") are rendered by the server from the actual receipt, not by the model.
An uncertain send is checked using the original daemon receipt; absence of a
receipt never authorizes resubmission. `accepted`, `acknowledged`,
`reply_received` and `outcome_reported` remain different states.

**Mute** stops microphone transmission. **Stop speaking** fences all queued and
in-flight speech, including a reply that is still being prepared, and keeps
accepted work running; that reply stays available as text and queued notices stay
quiet until your next turn. Speaking over a reply (barge-in) also cancels its
synthesis and any reasoning still running for the replaced turn. **End
conversation** releases the voice session and microphone, aborts paid requests
still in flight and invalidates any recognition still in progress. Task cancellation is an explicit request to the
persistent assistant and needs its real outcome.

If speech synthesis fails, that reply stops and the page shows "Speech
unavailable; read the reply"; the text, receipts and accepted work are kept.
Nothing is retried automatically at cost. If the cloud account reports exhausted
quota, Voice stops making paid transcription and reasoning requests (or speech
requests, for a speech quota), says so once, and status reports
`voice_cloud_quota_exhausted` until the configuration changes and the home server
restarts. A spoken question plays alone: other notices wait until it has been read
in full. Delivery to the media worker is not
proof that a person heard a result.

## Spoken decisions

The companion can list ordinary open operator questions and present one at a
time. The server binds its immutable question material, producer, digest and
60-second expiry to the voice session and **speaks the canonical prompt itself**;
the model never paraphrases it. The complete prompt is synthesized, then
transcribed in a separate verification request (no expected wording is supplied)
within 10 seconds, and released only on an exact match. Normalization preserves
negations, numbers, signs and operators. Generated audio never enters the operator
input path.

Only a completed playback with every frame transmitted arms the question. Speech,
Stop, End or expiry before that leaves it unarmed. One whole-prompt regeneration is
allowed after a provider or transport failure, never after a mismatch or
interruption. A later finalized turn must answer; vague or questioning answers are
refused. Before applying an answer the server rereads the question; a changed,
closed or expired question refuses. Composite questions use canonical chat replies
with `reply_to_question_id`; ordinary questions use `prompt.answer`. Generic
approval-like speech cannot bypass this path through the task tool.

This answers existing task questions; it adds no generic shell or SQL approval
system. Signed lifecycle designation/revocation and biometric consent remain
unchanged. A trusted authenticated phone identifies the device, not the speaker;
voice is not biometric authentication.

## Bounds, recovery and privacy

- All voice routes require authentication, exact Host and expected browser Origin.
  Native requests require the explicit native marker, no browser Origin or Fetch
  headers, and either the web token or verified proxy identity.
- Clients renew an authenticated control lease through session reads every two
  seconds. After 20 seconds without one, effects refuse; after 25 seconds, voice
  closes.
- At most two active sessions per host and six starts per minute; 30-minute
  absolute and five-minute idle limits. Per session at most 120 transcriptions,
  120 spoken segments, 120 reasoning requests and 120 turns. Utterances are at
  most 60 seconds; a group at most four utterances and 60 seconds of audio.
- Replies are spoken as at most 8 sentence segments (1,600 characters). Speech
  requests have first-byte (3 s), stall (2 s), attempt (45 s) and reply (60 s)
  deadlines. At most 2 seconds of audio is queued ahead of playback.
- Raw audio stays in memory and is discarded after recognition, failure or End.
  A private `voice.sqlite` stores text, request IDs, question bindings and
  receipts; no audio and no API key. Journal history has a 30-day window.
- A host restart marks old sessions interrupted; the next explicit start first
  closes known abandoned media calls. An unconfirmed close is reported honestly.
- `owner.lock` prevents competing hosts. After a crash, confirm the recorded PID
  is gone before removing this **voice-owned lock only**. Preserve `voice.sqlite`.

To disable, remove `PENTACLE_VOICE_ENABLED` from the launch environment, restart
that web host normally, and stop the media worker.

## Validation and acceptance boundary

```sh
node --test test/speech_core.test.js test/voice_companion_server.test.js test/voice_companion_browser.test.js
cd voice-worker && <media-venv>/bin/python -m unittest test_worker
```

`node test/voice_companion_visual.cjs` checks responsive browser assets with
fixture responses. The Node suites drive the actual controller with real HTTP
adapters against a loopback fake of the OpenAI API. The worker suite runs real
WebRTC, real WebRTC VAD on silence, and a cross-process test in which a WebRTC
microphone reaches one dispatched task and audible spoken receipt through the
real worker and Node controller (set `PENTACLE_TEST_NODE` to choose Node).

These tests do not establish recognition accuracy, live provider compatibility,
latency, acoustic behavior (echo, noise, quiet speech), native SDK compilation or
CarPlay operation. Before everyday use, qualify the live provider, the signed
native build, locked-phone operation, interruptions, car routes and task accuracy.
Keep the feature optional while those gates remain outstanding.
