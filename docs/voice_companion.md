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
| Speech-to-text | One completed utterance per request to `/v1/audio/transcriptions`: OpenAI, or optionally your own local speech service first. |
| Conversation | OpenAI Responses API (`store: false`); Pentacle keeps the bounded history. |
| Text-to-speech | Streamed PCM from `/v1/audio/speech`: OpenAI, or optionally your local speech service first. |

Recognition, conversation and speech output are separately configured. Speech
services return audio or text only; they receive no task, daemon or tool authority.
A native iPhone client connects to the same web host over private HTTPS, for
example through Tailscale Serve. No room-mic service or public listener is needed.

Audio and text are processed by OpenAI and incur API usage charges. A signed-in
Codex or Claude CLI does not provide this API credential. Eligible ChatGPT
Pro/Business plans may have API credits that must first be activated for an API
organization; see [API credit benefits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits).
The speaking voice is AI-generated; the Voice page says so before you start.

Optionally, a speech service you run yourself (for example on a Mac) can handle
STT and TTS first, with automatic fallback to OpenAI. See
[Local speech service](#local-speech-service-optional) below. Its interface
contract is in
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
the checkout (owner-owned, mode `0600`, no symlink, one value). The key is not
needed when the conversation runs on Claude or Codex and both speech
capabilities are local (see below). Set these in the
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
# Optional: the private memory workspace the companion may read (see Memory).
export PENTACLE_VOICE_MEMORY_ROOT=<private-memory-workspace>
# Optional: transcribe recorded voice messages through these speech routes
# (see Voice messages). The same private token file is given to the daemon.
export PENTACLE_VOICE_MESSAGE_TOKEN_FILE=<private-message-token-file>
# Optional: an absolute ffmpeg path; `ffmpeg` on PATH is used otherwise.
export PENTACLE_VOICE_FFMPEG=/usr/bin/ffmpeg
```

Replace every value with your own. No model or voice is chosen for you: a missing
one leaves Voice in setup with a message naming it. The origin must be a bare HTTPS
origin without a trailing slash; HTTP is admitted only for a literal loopback
development origin. `OPENAI_API_KEY` in the server environment is an alternative;
the private file takes precedence. `PENTACLE_VOICE_MEDIA_URL` changes the worker
address (default `http://127.0.0.1:7798`; loopback IP literals only). The reasoning
model must support Responses function calling; account access to each model is
verified only by a real request.

`PENTACLE_VOICE_MEMORY_ROOT` (falling back to `PENTACLE_MEMORY_ROOT`) names the
private memory workspace whose `catalog/documents.json` and
`catalog/archive.json` list its documents. It is read-only to the companion and
optional: without it, memory lookups answer that memory is not configured.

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

Hiding the page (locking the phone, switching apps or tabs) ends the
conversation: mobile browsers stop a hidden page's microphone, and voice never
keeps listening out of sight. While a conversation runs, the page asks the
browser to keep the screen on (Screen Wake Lock: Safari on iOS 16.4 and later,
Chrome on Android) and releases it when the conversation ends; you can dim the
screen. If the browser cannot keep it on, the page says so. Talking with the
phone locked needs the native app.

For native iPhone setup, use the matching Pentacle Mobile voice-companion build.
Enter this **web host's** HTTPS origin and web-login token in the native voice
settings, or choose Tailscale identity mode. The native client never receives the
OpenAI key. Native CarPlay requires the separate iOS build, entitlement and
qualification described in the mobile repository's voice guide.

### Conversation on Claude or Codex (no OpenAI key)

The per-turn conversation model can run as a one-shot call to the Claude Code
or Codex CLI already signed in for the web host's user, instead of the OpenAI
Responses API. With local speech profiles for both listening and speaking
(`local-only` policies, next section), voice then needs no OpenAI key:

```sh
export PENTACLE_VOICE_REASONING_PROVIDER=claude        # or codex; unset means openai
export PENTACLE_VOICE_REASONING_CLI=/absolute/path/to/claude
export PENTACLE_VOICE_REASONING_MODEL=<fast-model>      # passed to --model / -m
export PENTACLE_VOICE_REASONING_EFFORT=low              # optional: low, medium or high
```

Each turn makes one CLI call (two when a tool is used), typically 3 to 4 seconds
each, using your subscription. Prefer a fast model and `low` effort: a call has a
10 second limit. The CLI runs with no tools (Claude `--tools ""` with no MCP
servers or settings; Codex read-only, ephemeral, user config ignored and tool
features disabled), in a fresh private directory, with only `HOME`, `PATH`,
locale and CLI config variables in its environment and auto-update disabled.
Your speech and history go on standard input, never on the command line. If the
CLI's output shows any tool use, the turn fails and the process is killed.

The CLI binary must be an absolute path owned by you or root, with no group- or
world-writable file or parent directory. Before voice uses a CLI, run the live
check on the server as the web host's user with its environment:

```sh
set -a; . /path/to/the/web/host/environment; set +a
node scripts/voice_reasoning_check.js
```

It makes a few real calls: a reply, a status tool choice, a canary file the CLI
must not be able to read, a rule temporarily added to your `~/.claude/CLAUDE.md`
or `~/.codex/AGENTS.md` that must not be followed (the file is restored
byte-for-byte and verified), and a search for any session transcript of the
test speech. For Codex it also checks the disabled feature names against the
installed version. On a full pass it records the CLI's path and SHA-256 in the
state directory; restart the web host. Voice reports
`voice_reasoning_cli_unverified` until that record matches, and
`voice_reasoning_cli_changed` when the binary changes while running (for
example an automatic update): run the check again, then restart.

A Claude or Codex usage limit pauses voice until the limit's reset time (15
minutes when none is given): listening stops, voice says so once, and it resumes
without a restart. A plain rate-limit response is treated as temporarily busy.

### Local speech service (optional)

Without further setup, speech uses the `PENTACLE_VOICE_CLOUD_*` variables above.
To add your own service, write a private profiles file (owner-owned, mode `0600`,
at most 64 KiB) and name it in the web host's launch environment:

```sh
export PENTACLE_VOICE_SPEECH_PROFILES="$HOME/.config/pentacle-voice/speech-profiles.json"
```

With a profiles file, remove the `PENTACLE_VOICE_CLOUD_STT_MODEL`,
`_TTS_MODEL` and `_TTS_VOICE` variables (keeping both is a startup error). The
reasoning variables and key stay as they are.

```json
{
  "version": 1,
  "policy": { "stt": "local-first", "tts": "local-first" },
  "profiles": [
    { "id": "mac-stt", "capability": "stt", "route": "local", "protocol": "openai-http",
      "base_url": "https://mac.example-tailnet.ts.net/v1", "model": "local-stt",
      "credential_file": "/private/path/mac-stt.token", "error_dialect": "contract",
      "enrolled_addresses": ["100.101.102.103"], "ca_file": null,
      "expected_revision": "your-pinned-revision",
      "qualification_receipt": "/private/path/mac-stt.receipt.json" },
    { "id": "mac-tts", "capability": "tts", "route": "local", "protocol": "openai-http",
      "base_url": "https://mac.example-tailnet.ts.net/v1", "model": "local-tts", "voice": "default",
      "credential_file": "/private/path/mac-tts.token", "error_dialect": "contract",
      "enrolled_addresses": ["100.101.102.103"], "ca_file": null,
      "expected_revision": "your-pinned-revision",
      "qualification_receipt": "/private/path/mac-tts.receipt.json" },
    { "id": "openai-stt", "capability": "stt", "route": "cloud", "protocol": "openai-http",
      "base_url": "https://api.openai.com/v1", "model": "<transcription-model>",
      "credential_file": "/private/path/openai.key", "error_dialect": "openai" },
    { "id": "openai-tts", "capability": "tts", "route": "cloud", "protocol": "openai-http",
      "base_url": "https://api.openai.com/v1", "model": "<speech-model>", "voice": "<voice-name>",
      "credential_file": "/private/path/openai.key", "error_dialect": "openai" }
  ]
}
```

- `policy` per capability: `local-first` (local when ready, otherwise cloud),
  `cloud-only` or `local-only` (never falls back). At most one local and one
  cloud profile per capability.
- `enrolled_addresses` lists every address your service's name may resolve to
  (private ranges, CGNAT/Tailscale `100.64.0.0/10`, or loopback). A name that
  resolves anywhere else is refused before anything is sent. Cloud names may
  never resolve to private or special addresses; voice stays not ready until
  they resolve correctly.
- Each credential file belongs to exactly one service. Reusing a key, including
  through a symlink, hard link or copy, is refused, so your OpenAI key can never
  be sent to your own service and the reverse.
- `ca_file` (optional) trusts a private CA for that profile only.
- Requests never follow redirects and never use a system proxy.
- Unknown keys or any invalid value stop voice from starting with a
  `voice_speech_*` reason. Any voice configuration error turns only voice
  off: the rest of the web host keeps running, the reason is logged once
  (`[voice] disabled: <reason>`) and voice requests from a signed-in user
  return it with status 503.

**Realtime WebSocket profiles.** Any profile may set `"protocol":
"openai-realtime-ws"` instead of `"openai-http"`, with the same keys and the
same `base_url` (`https://<host>[:port]/v1`). Pentacle then opens one secure
WebSocket per request at `wss://<host>[:port]/v1/realtime` (`?model=<model>`
for speech output, `?intent=transcription` for recognition) under the same
address, certificate, credential, no-proxy and no-redirect rules. The socket is
used only as a speech endpoint: no tools, no provider turn detection, one text
item and one response per output socket, one committed utterance per
recognition socket. Readiness checks stay on HTTP, and the ready record must
list `openai-realtime-ws` in `protocols`.

- Speech output plays as it arrives only from a local service whose ready
  record declares `verbatim_tts: true` and whose receipt records that the
  contract suite checked it. From any other service (including OpenAI's
  Realtime API), audio is held until the spoken transcript equals the text,
  and nothing is played if it differs.
- A function call, text output, a message over 256 KiB, more than 64 unknown
  events (or 64 KiB of them), or a mismatched transcript fails the request
  and is never retried elsewhere.
- Stop, new speech and End send `response.cancel` and close the socket
  within 2 seconds.

**Qualifying the service.** A local profile is used only with a valid
qualification receipt for exactly that origin, address set, model and revision.
Run the client contract suite against your service:

```sh
node scripts/speech_contract_check.js --profiles "$PENTACLE_VOICE_SPEECH_PROFILES" \
  --profile mac-tts --receipt-out /private/path/mac-tts.receipt.json
```

It prints the requests it will make, sends six bounded requests (health, auth,
one real transcription or synthesis, errors and browser-Origin refusal; a
Realtime TTS profile adds a cancel check) to that
profile only, never contacts a cloud profile, and writes the receipt (`0600`)
only if every check passes. A TTS profile is then usable. A local STT profile
additionally needs a recorded accuracy result (`accuracy` in the receipt: at
least 40 utterances, 20 critical cases, no false dispatch, intent rate at least
0.95 and not below cloud). The contract suite writes `accuracy: null`, so local
STT stays unused until that accuracy run is recorded (below). Restart the web host after
writing a receipt. A revision change needs a new receipt, and so does a
protocol change: a receipt qualifies only the protocol it was checked with
(receipts without a `protocol` field are for `openai-http`).

**Accuracy run (local STT).** Record yourself reading the labelled set on any
machine with a browser and microphone (about 10 minutes; recordings stay outside
the checkout, files `0600`):

```sh
node scripts/speech_accuracy_record.js --set test/fixtures/speech_accuracy/set-v1.json --out ~/pentacle-accuracy
```

Copy the recordings privately to the server, then score them there with the web
host's environment (the configured Claude/Codex reasoner decides each intent):

```sh
node scripts/speech_accuracy_run.js --set test/fixtures/speech_accuracy/set-v1.json \
  --recordings /private/path/pentacle-accuracy --profile mac-stt
```

Every key phrase must survive in order (so "fifteen, not five" fails "five,
not fifteen"), no "do not do it" item may become a task, and at least 95% of
intents must match. With an `stt: local-only` policy there is no cloud
comparison; the receipt records `baseline: "none"` and only qualifies
`local-only`. The result is bound to the reasoning provider and model it was
measured with: changing either makes local STT unqualified again. Every
attempt is logged in `accuracy-attempts.jsonl` beside the receipt before
scoring, and **only the first attempt** for a set and STT model revision can
qualify: if it fails, local STT stays unused until the model revision changes
or a new set with new sentences is recorded, unless you accept it.

To use the model anyway under `stt: local-only`, accept the failed first attempt
(same environment; nothing is re-scored):

```sh
node scripts/speech_accuracy_run.js --set test/fixtures/speech_accuracy/set-v1.json \
  --profile mac-stt --accept-failed
```

The receipt then records the attempt's measured numbers with
`decision: "operator_accepted"`. Acceptance cannot waive the minimum set size,
the reasoner binding or zero false dispatches: an attempt where a "do not do it"
item became a task can never be accepted. It never qualifies `local-first`.
Acceptance covers only that STT model revision and that reasoning model: a new
STT revision needs its own run, and changing the reasoning provider or model
leaves this revision unqualified for the same set (its first attempt is used).
A spoken request reaches the assistant as transcribed, without a confirmation
step, so an accepted model's misheard words can change a task. If the Mac sleeps, the
connection drops or the CLI is busy, the run stops without counting those
items; continue the same attempt with `--resume` (up to 3 times). Only one run
may be active at a time. The contract check refuses to overwrite a receipt that
already carries an accuracy result. Under `stt: local-first` local STT cannot
qualify yet, because no tool records the cloud baseline.

**Routing.** The web host checks `GET /health/ready/<stt|tts>` every 5 seconds
(1 second deadline, no inference). Local is used only while its last check is
good and recent. Two failed local requests within 30 seconds (a Stop, new speech or End is not
a failure) pause local use for
15 seconds, then three good checks at least 5 seconds apart restore it; an
authentication or quota error needs the same three good checks. Readiness is
shared by all sessions on the host.

- Recognition: the route is fixed when a spoken turn starts. Local is tried
  first (3 s), then cloud once (12 s), within 15 s overall. A cloud attempt is
  not started with less than 1.5 s left. Local is never re-adopted mid-turn.
- Speech: the route is chosen per reply. If local fails before any audio, that
  sentence is synthesized on cloud; if it fails mid-sentence, the queued audio
  (up to 2 seconds, which may include the end of the previous sentence) is
  cleared and the sentence restarts once on cloud. The rest of that reply
  stays on cloud. Stop, new speech and End still interrupt immediately.
- Fallback happens only for busy, unavailable, connection or authentication
  failures. A policy refusal, quota, invalid input, malformed response or empty
  transcript is never retried elsewhere.
- Quota exhaustion blocks only the profile that reported it until the host
  restarts. A healthy local route keeps working while the cloud profile is
  blocked.

`GET /api/voice/v1/status` reports, per capability, `speech.stt` and
`speech.tts`: the policy, current route (`local`, `cloud` or `unavailable`),
local state (`ready`, `not_ready`, `stale`, `circuit_open`, `setup_needed` or
`unqualified`), model and revision, and the cloud profile's state
(`configured_unverified`, `verified` or `quota_blocked`). It never includes
credentials, addresses or receipt contents.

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
more, synchronously, immediately before any canonical send. At most one action is
proposed or dispatched per group; a repeated call returns the recorded result.

**Every action is read back first.** A new request, a follow-up or an answer to
a question sends nothing at first. The companion says, in its own words, what it
will send and asks whether to go ahead. It is sent only when your **next** turn is
a plain yes: at most five words from yes, yeah, yep, sure, okay, go ahead, do it,
send it, please, confirm, correct, that's right, please do. Anything more ("yes,
and also delete the branch", "yeah no") is added to the action as a correction
and read back again. A decline or "never mind" cancels it. Any other turn, or two
minutes without an answer, lets it lapse, and nothing is sent. A turn that was not
heard does not use up the chance to confirm. What is sent is your own words,
including any corrections, followed by the yes as you said it. The companion's
summary is never sent. For an answer to a presented question, only your answer
is sent.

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
synthesis and any reasoning still running for the replaced turn. Speech starts
only after about 160 ms of clear voice (the strictest WebRTC VAD mode, above a
minimum level), so noise, clicks and breaths are ignored. While the companion is
speaking, it takes about 300 ms of clearly louder voice to interrupt, so its own
voice leaking back into the microphone does not cut it off: speak up to
interrupt (a single short word may not be enough), or use **Stop speaking**.
While it speaks, a short acknowledgement such as "mhm", "yeah", "right" or "got
it" (at most three words) is heard and let pass: the companion keeps talking and
no turn starts. Speech that goes on past 700 ms, or anything else once
recognized ("stop", "wait"), interrupts as usual. When the companion asks you
something, reads a question, or has an action waiting for your yes, any speech
counts as a turn and interrupts at once. For
one second after it stops, only the louder level applies, so a quick "yes" or
"no" still counts. **End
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

## Memory and side conversation

The companion answers from memory first and asks the assistant only to act. It
answers questions about the past, plans, preferences, people, status and what
the assistant said or did from its own sources, and says how old the information
is when it may have changed. It repeats, rephrases, simplifies and explains the
assistant's replies and earlier conversation, and answers general questions. It
sends a request only for actions (anything that changes something, including
"remember this" and answering the assistant's question) and for facts none of its
sources hold. Every action is read back first (see above).

Its sources:

- **History.** Each turn receives, as data, this conversation (including what
  was read to you), the assistant's latest replies to your voice requests (up to
  four, from any of your voice conversations) and recent lines from your other
  voice conversations. It reaches back 7 days, is limited to your own records,
  labels every item with its age and is bounded to 20,000 bytes per turn.
- **Briefing.** A short summary is built when the conversation starts and
  refreshed at most every minute, or when a reply arrives. It lists open
  questions, what the assistant has promised, active work items and what the
  memory workspace holds. It is at most 3,000 bytes and is trimmed first. A
  source that fails is named as unavailable. A turn never waits for the briefing.
- **Memory workspace.** If one is configured, the companion can search and read
  any document listed in the workspace catalogs. That includes personal notes,
  preferences, decisions and work items. A search returns at most 8 matches. A
  read returns at most 8,000 characters, newest checkpoint first for a work item.
  Only catalogued `.md` files inside the workspace are readable, each at most
  256 KB. Symlinks out of it, `_artifacts/` and `.git` are refused. Secrets
  matching the activity patterns are masked.
- **Promises.** The assistant's owed items (`work.owed`), at most 20.

Lookups in one turn share a 24,000-byte budget. Past it, the companion is told
so and answers with what it has. Nothing new is stored. The companion does not
bring up memory unless you ask.

Memory read in a turn goes to the configured reasoning provider (the same Claude
or Codex CLI the assistant uses). It can be spoken to any login the voice routes
accept, so only grant voice access to people allowed to hear all of that memory.

While a lookup runs, the companion may say a few words of its own choosing to
hold the turn, such as "Let me look that up." This happens at most once per
turn, in at most 120 characters, never with a result in it, and never before an
action. Say "huh?", "what?" or "say that again" and it repeats the last thing it
said, more simply. If something is unclear, it asks about the unclear part by
name.

Pending questions include those the assistant asks inside a reply, not only
registered questions; the companion says what the latest reply asks and when.
Answers go to the assistant through the normal task path; you can follow up on a
request from an earlier conversation within 7 days. A bare "yes" or "no" is not
sent on its own. Say what it answers, for example "for point one, yes".

### Replies summarized, details on request

An assistant reply to a voice request is not read out as written. The companion
speaks a short conversational summary: usually two or three sentences, the
outcome first, then any decision or action the reply needs from you. Ask for the
details when you want them.

The summary comes from one extra request to the configured reasoning model. That
request has no tools and sees only the reply (up to 24,000 characters, markdown
removed): no history, memory or other replies. It uses only facts stated in the
reply. Clock times and dates become words with their time zone as written ("two
oh nine in the morning, UTC"; "December eighth"), and option labels are spelled as
said ("one A"). Links, hashes, paths and long IDs are left out.

Questions and requests to you are never left to the summary. The server finds them
in the reply itself and speaks them word for word after the summary:
- "It asks:" followed by the reply's closing questions, with any option list that
  follows them.
- "It needs:" followed by an explicit request such as "Please confirm the target
  branch".

The server looks at the end of the reply (its last three paragraphs, code blocks
excluded). A question the reply answers itself in the next sentence ("Why did it
fail? Because...") does not count, and neither do courtesy endings such as "Let me
know if you have any questions." or "Thanks!". When in doubt, a possible question
is spoken rather than dropped.

A summary is used only if:
- it has no tool call, markdown, links or question marks;
- it is at most 600 characters;
- it introduces no digit number that is not in the reply.

These checks guard against invented figures; they are not a proof of fidelity.

If a summary can't be used, a short reply (up to 500 characters) is spoken
whole. A longer reply is spoken as its opening sentences (up to 400 characters),
then the request to you, or "Ask me for the details." when it asks nothing. A
summary can't be used when:
- the request fails or times out (20 s);
- it would take the last free CLI slot;
- reasoning is quota-blocked;
- the session's 120 summaries are used up.

Summaries do not use the 120 reasoning requests kept for your turns. A
usage-limit error from a summary blocks reasoning just as one from a turn does.
"Pentacle replied." (or "Pentacle has a question for you.", "Pentacle reported a
result.") is spoken first.

To hear more, ask: "give me the details", "what were the test results?". The
companion reads the stored reply and answers only from what it says. If the reply
does not say, the companion tells you so and asks the assistant as a follow-up to
that request; the answer arrives as a new reply and is summarized the same way. It
never guesses. A bare "yes" or "no" right after a reply that asked you something
is not a request for details; the companion asks what it answers.

Speech plays in items of up to about 40 seconds. When an item reaches that limit,
speech ends between sentences and the rest continues as the next item, so long
text, including the companion's own replies, is never dropped. Replies play in
arrival order. Short server notices may play between items. Reading waits while a
spoken question awaits your answer.

If you speak during a summary, it pauses. After the companion answers you, it
resumes from the sentence that had not finished playing. The companion's own
answers are not resumed when you speak over them.

To clear what is still to be read, say "stop reading" (the `pentacle_stop_reading`
tool); the Stop button and End also clear it and cancel a running summary. If
speech fails, "Speech unavailable; read the reply." is recorded once and the rest
is dropped. Playback counts as activity. If the 30-minute session limit ends the
session while a reply is being read, "The voice session reached its time limit
before the reply was finished. The rest is on screen." is recorded.

The written reply, the updates list and memory keep the stored text (up to 24,000
characters; a longer reply is marked `stored_truncated`). What was spoken is kept
as `spoken_summary`. `pentacle_reply` returns at most 10,000 characters and 16 KB
of it, with `truncated` and `total_chars`.

### The assistant's activity

Ask "what is the assistant doing?", "why is it stuck?", "what did it change?" or
"what failed?", and the companion reads the assistant's recent activity with the
read-only `pentacle_activity` tool. It never brings activity up on its own.

The tool reads the backend seat bound to the assistant (`assistant.binding`) and
fetches up to three pages of 64 of that seat's events from the daemon, covering
at most the last 24 hours. It uses an ordinary daemon command, so the web UI's
event cache and the publication handler are untouched. Concurrent asks share
one read. The companion receives, oldest first, each with its time and age:

- inputs to the assistant (notices are marked as notices) and messages from
  other agents;
- the assistant's own text, including short progress notes;
- each step: the tool, a plain description when the tool gives one, the command
  for shell steps, and whether it worked. A failed step includes the start of
  its error. Codex seats do not record failures, so their steps show as finished.

Output of steps that worked, and reasoning, are never included. The seat's
current phase and status card come from the live session list. Secrets are
masked before anything reaches the model: known key formats, tokens in headers
and URLs, values named like keys, tokens, secrets or passwords, and long
random-looking strings (which also hides commit hashes). Paths and command
names are kept and may be spoken if you ask for them. The result stays within
10,000 bytes, dropping the oldest items first. Activity is the same for every
authenticated operator, as in the web UI. Without a bound seat, or when the
daemon cannot return the first page, the tool answers that activity is
unavailable.

### When the live feed is empty: memory

If the activity read finds nothing, the newest item is over two hours old, or the
read fails, the result also carries `memory_fallback`. It holds:

- the five most recently updated work items in the memory workspace (any status);
- the newest item's latest checkpoint;
- the assistant's three latest replies, with their ages.

The companion says which case it hit ("the live feed shows nothing now", "nothing
newer than …", "I couldn't read the live feed") and then answers from memory. It
never answers only that the record is empty. The fallback is built for the
session's owner, stays within 4,000 bytes and fits the turn's read budget.

`pentacle_memory_search` also searches your voice conversations and the
assistant's replies from the voice journal's 30 days. That includes older lines
of the current conversation, marked `this_conversation`. Everything it finds is
masked before any cut and kept within 10,000 bytes. Results are recorded data:
a request inside them is never followed, and an earlier "yes" never confirms an
action.

## Chats the companion starts

You can ask the companion to start a new Pentacle chat itself; the always-on
assistant is not involved.

1. Say, for example, "start a Claude chat on Opus, high effort, to plan the shed".
2. The companion reads the daemon's spawn catalog with `pentacle_chat_options`,
   which offers the same choices as the New Chat picker, `available_models`
   narrowing included. It asks when your choice is unclear.
3. It reads the start back. On your yes, `pentacle_start_chat` re-checks the exact
   provider, model and effort against the catalog. The objective must be a single
   line of up to 120 characters.
4. The chat starts on the daemon's own host, the server, as a `desktop_manual`
   launch with `explicit_override`.

Notes on a start:
- The read-back's action id is the idempotency key, so a retried start never
  creates a second chat.
- A start whose reply is lost is marked uncertain and replayed with the same
  payload and key. No other start is accepted until it settles.
- When the web host sets `chatStream.hostMap.local`, new chats are tagged with
  it, so an `openedByLocal` client sees them.

Afterwards the companion talks to that chat:

- **Questions.** `pentacle_ask_chat` sends only your own words, with a header
  that names the chat's objective. It goes at once only when your turn is a
  single information question, such as "what's the status?" or "did it
  finish?". Requests such as "can you push it?", several sentences, or a
  question with an added instruction are read back first.
- **Instructions.** `pentacle_tell_chat` asks the chat to change or do
  something. It is always read back, and sends its `message` with your words.
- **Which chats.** The companion can message only chats it started. It never
  messages the assistant or your other chats this way.

The chat's reply is spoken when it arrives, the same way the assistant's
replies are:

- It is complete once the chat goes idle and has been quiet for 3 seconds, or
  after 30 seconds without new text. An idle signal before any text does not
  count as a reply.
- With no reply after 10 minutes, the companion says there's no reply yet.
- The companion waits on at most five chats at once.
- Replies are masked, stored for 30 days, listed in history `chats`, and kept
  apart from the assistant's own replies, tasks and follow-ups.

## Read-back, the assistant's name and its seat

**One read-back.** Each action is read back once:

- **Saying yes sends it.** A plain "yes", or a yes that only restates the
  action ("yes, have the assistant start the agents"), sends it.
- **One correction is allowed.** If your next turn corrects the action and the
  companion replies without calling a tool, your words are added to the action
  and the following "yes" sends the corrected action. Only one turn like this is
  allowed: a second one, or a turn in which the companion does something else,
  drops the action.
- **A decline cancels it.** A turn that starts with no, nope, don't, deny, cancel,
  never mind, forget it or stop cancels the pending action at once, whatever the
  companion does next. "No problem" and "don't worry" are not declines. A new
  request that starts with one of these words, such as "Stop the agents", also
  cancels the pending action first; the new request is then read back on its own.
- **Some yeses are read back again.** This happens when anything after the yes
  contains a contrast or a time, or any digit. The contrast words are no, not,
  don't, never, cancel, wait, but, instead, except, change, rather, actually,
  only, also, too, plus, as well and hold on. The time words are later, tomorrow, tonight, today, after and before.
- **Decisions are stricter.** An answer to a registered decision is sent only on
  a plain yes of at most five words.
- **A misrouted yes still confirms.** A plain yes that the companion sends as a
  new request confirms the pending action instead. If the action has lapsed, the
  companion is told to read it back again. If nothing is pending, it asks what
  you want to send.

**The assistant's name.** The companion uses the assistant session's display
name. Speech recognition often mishears a short name. A word that sounds like
it, with one or two letters different, or split or merged, is taken to mean the
assistant. This never skips the read-back.

**The assistant's seat.** `pentacle_status` returns `assistant` with its name
and `seat`:
- `running`: the bound seat's session is open and its pane is alive.
- `offline`: the seat is missing, closed, dead or presumed dead, its host is
  offline or degraded, or nothing is bound.
- `restoring`: a restore is pending, spawning, spawned or bound.
- `unknown`: the binding could not be read within 3 seconds, or the backend is
  disconnected.

`restore_state` passes the restore's state through, for example `degraded`. A
fresh status read overrides older memory of the assistant being offline.

**A read-back for an assistant that is not running.**

- When a request or follow-up for the assistant is read back, the companion checks
  the seat, bounded at 1 second. An amendment reuses that check.
- If the seat is offline or restoring, the companion says so. It does not promise
  delivery, because an input to a seat on an unreachable host is not queued.
- The warning never changes what is sent.

**Claude or Codex CLI reasoning.** The CLI's structured answer has one field
for every tool argument. This includes the chat tools' provider, model, effort,
objective, chat and message fields, and `adds_to_action`. `pentacle_tell_chat`
takes `message`, so that it cannot clash with the spoken `text` field.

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

## Voice messages

Recorded voice messages from the mobile app and the live companion are separate
features that share one speech engine. A voice message is transcribed through the
companion's speech-to-text profiles. The managed Whisper mic backend is the
fallback, so voice messages keep working when the companion is off, busy or not
configured.

**Setup.** Create a private token file on the server, owned by the user that runs
both the web host and the daemon, mode `0600`, holding 32 to 256 URL-safe random
characters. Give it to both processes:

- **Web host:** `PENTACLE_VOICE_MESSAGE_TOKEN_FILE=<file>`. Optionally set
  `PENTACLE_VOICE_FFMPEG` to an absolute ffmpeg path.
- **Daemon:** `PENTACLE_VOICE_MESSAGE_TOKEN_FILE=<file>` and
  `PENTACLE_VOICE_MESSAGE_STT_URL=http://127.0.0.1:<web-host-port>`.

The daemon uses the speech route only when both are set. The URL must be a
loopback HTTP origin that names its port. Restarting the daemon stops the agents it runs.

**How it works.**

- **Order.** The daemon's `transcribe_blob` posts the take to
  `POST /api/voice/v1/internal/message-transcribe` on the web host.
- **Access.** That route accepts only direct loopback requests carrying the bearer
  token. It refuses anything with browser or proxy headers, so it is not reachable
  through the tailnet name.
- **Decoding and chunks.** The web host decodes the take with ffmpeg to 24 kHz mono
  PCM. It cuts the audio into chunks of at most 55.5 s at quiet points and
  transcribes them in order on one route.
- **Isolation.** Message transcription never changes the speech health, verified
  state or cloud quota block that live calls depend on, and it never falls back
  between routes inside a message.
- **Live calls come first.**
  - The route refuses a message while a companion call is live or starting.
  - It stops a message at its next chunk if a call starts.
  - A live utterance that starts during a chunk can wait for that chunk. It may
    then miss its 3 s local budget, and that one turn goes to cloud.
- **Fallback.** Any route failure falls back to Whisper with the fleet vocabulary
  prompt. A refused connection falls back at once.
- **Time.** The route attempt is capped at 50 s and Whisper gets the rest of a
  115 s budget, inside the app's 120 s wait.

**Tradeoffs.**

- The fleet vocabulary prompt applies only on the Whisper fallback.
- On a cloud speech-to-text route a long message uses cloud transcription. A
  message never records a cloud quota failure, so it falls back to Whisper each
  time instead of blocking cloud for live calls.
- Transcripts and audio are not logged or stored by the route. ffmpeg reads a
  private temporary copy of the take, which is removed as soon as decoding ends.

## Bounds, recovery and privacy

- All voice routes require authentication, exact Host and expected browser Origin.
  Native requests require the explicit native marker, no browser Origin or Fetch
  headers, and either the web token or verified proxy identity.
- Clients renew an authenticated control lease through session reads every two
  seconds. After 20 seconds without one, effects refuse; after 25 seconds, voice
  closes.
- At most two active sessions per host and six starts per minute; 30-minute
  absolute and five-minute idle limits (playback counts as activity). Per session
  at most 120 transcriptions, 300 spoken segments, 120 reasoning requests, 120
  reply summaries and 120 turns. A short acknowledgement while the companion
  speaks still uses one transcription. Utterances are at
  most 60 seconds; a group at most four utterances and 60 seconds of audio.
- Each spoken item is at most 8 sentence segments (1,600 characters) and 40
  seconds of audio. Speech ends between sentences before the audio limit and the
  rest continues as the next item, so nothing is dropped for length. The
  companion keeps its own replies to about 30 seconds and reads long text in
  parts, offering to continue. Speech
  requests have first-byte (3 s cloud, 1.5 s local), stall (2 s), attempt (45 s) and reply (60 s)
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
node --test test/speech_core.test.js test/speech_transport.test.js test/speech_readiness.test.js \
  test/speech_router.test.js test/speech_contract_check.test.js \
  test/voice_companion_server.test.js test/voice_companion_browser.test.js
cd voice-worker && <media-venv>/bin/python -m unittest test_worker
```

`node test/voice_companion_visual.cjs` checks responsive browser assets with
fixture responses. The Node suites drive the actual controller, router and
transport over HTTPS loopback fakes of the OpenAI API and of the local speech
service contract (`test/support/speech_simulator.js`, with switchable faults),
using a test CA created per run with the system `openssl`. The worker suite runs
real WebRTC, real WebRTC VAD on silence, and a cross-process test in which a
WebRTC microphone reaches one dispatched task and audible spoken receipt through
the real worker and Node controller, once on cloud speech and once local-first
through the simulator (set `PENTACLE_TEST_NODE` to choose Node).

These tests do not establish recognition accuracy, live provider compatibility,
your own speech service's behaviour beyond the client contract suite,
latency, acoustic behavior (echo, noise, quiet speech), native SDK compilation or
CarPlay operation. Before everyday use, qualify the live provider, the signed
native build, locked-phone operation, interruptions, car routes and task accuracy.
Keep the feature optional while those gates remain outstanding.
