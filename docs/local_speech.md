# Optional local VibeVoice speech

Pentacle can synthesize conversational replies locally using Microsoft's
VibeVoice-Realtime-0.5B. Speech recognition and the voice companion's conversation
still use OpenAI Realtime and require a project API key/access. Agent execution
and permissions stay in Pentacle's existing authenticated controller. This does
not make the entire conversation offline. Nothing is enabled by installing it.

The browser and native clients keep their WebRTC audio path. A private home-server
worker receives microphone audio, sends it through Pentacle's server to the
recognition provider, and sends locally synthesized replies back to the client.
Do not publish the worker port. It accepts authenticated loopback HTTP/WS only.
Use the existing authenticated Pentacle HTTPS host to start a conversation.

## Install an isolated speech environment

Use Python 3.13 and Git. macOS Apple MPS, Linux/Windows CUDA and CPU are selectable
when the installed PyTorch supports them. The implemented device selection is
portable; only macOS arm64/MPS has real model evidence so far. Other OS/device
combinations require qualification. CPU support does not imply conversational
speed. Explicit device selection fails if unavailable; `auto` chooses CUDA, then
MPS, then CPU. There is no automatic cloud or different-model fallback.

From the repository, using a new directory outside the checkout:

```sh
python3.13 -m venv "$HOME/.local/share/pentacle-speech/venv"
"$HOME/.local/share/pentacle-speech/venv/bin/python" -m pip install -r voice-worker/requirements.txt
"$HOME/.local/share/pentacle-speech/venv/bin/python" -m pip install --no-deps \
  'vibevoice @ git+https://github.com/microsoft/VibeVoice.git@16fb2cb1217c9934a886e1948ffb06120caa2df5'
"$HOME/.local/share/pentacle-speech/venv/bin/python" voice-worker/prepare_assets.py \
  --assets "$HOME/.local/share/pentacle-speech/assets" --download
"$HOME/.local/share/pentacle-speech/venv/bin/python" voice-worker/smoke.py \
  --assets "$HOME/.local/share/pentacle-speech/assets" --device auto
```

On Windows use the environment's `Scripts/python.exe` and a private absolute data
directory. Configure a matching supported PyTorch CUDA wheel when needed, following
[PyTorch's installation instructions](https://pytorch.org/get-started/locally/).
The optional worker has its own dependencies; do not install them into the room
mic service or change the desktop's Node environment.

Microsoft's inference helper currently requires Transformers 4.51.3, which has
published advisories, including [malicious model configuration loading](https://github.com/advisories/GHSA-29pf-2h5f-8g72).
This integration uses fixed offline VibeVoice/Qwen snapshots and does not expose
general model loading, training, conversion or custom generation code to clients.
Those restrictions are an application-specific mitigation, not a clean dependency
audit. Diffusers is pinned to the compatible patched 0.39.0 release. Do not reuse
this isolated environment to load arbitrary models or voice files.

The download step pins the model, tokenizer, source and stock voice. It requires a
new empty assets directory and downloads several GB. Runtime startup uses local
files with Hugging Face offline mode, safetensors model weights, a checked stock
voice digest and restricted cache deserialization. It never runs custom remote
model code or loads an arbitrary custom voice pickle. Microsoft currently uses
an older stock-cache serialization format; an allowlisted inert container adapter
keeps it compatible with current restricted PyTorch loading.

`smoke.py` uses synthetic text, no microphone or API call. It reports selected
device, first-chunk latency and real-time factor after warmup separately from cold
warmup metrics. A factor above 1 means synthesis took longer than its audio;
`performance_warning` is true. These numbers measure this local TTS check, not
round-trip conversation latency, word accuracy or actual CarPlay performance.
The first model load and hardware initialization can be substantially slower.

## Configure the private worker

Create a private random credential file outside the checkout using your normal
secret manager, containing 32–256 URL-safe characters. The same file may be read
by the worker and web host on one machine. Keep it owner-only (`0600` on Unix),
with a private parent directory. On Windows restrict its ACL to the service user;
POSIX mode checks do not establish Windows ACL protection. Never paste it in a
browser, client, repository or chat.

Set these in the worker's launch environment:

```text
PENTACLE_SPEECH_TOKEN_FILE=<absolute-private-credential-file>
PENTACLE_SPEECH_ASSETS=<absolute-prepared-assets-directory>
PENTACLE_SPEECH_MODEL=realtime-0.5b
PENTACLE_SPEECH_DEVICE=auto
PENTACLE_SPEECH_BIND=127.0.0.1
PENTACLE_SPEECH_PORT=7795
```

Run the worker with the isolated Python:

```sh
"$HOME/.local/share/pentacle-speech/venv/bin/python" voice-worker/worker.py
```

It loads and warms the model before accepting calls. Keep process logs private.
No microphone capture or conversation starts at worker launch. An unavailable
model/device or incompatible package fails startup; run `smoke.py` first.

Alongside the [existing voice configuration](voice_companion.md), set these in
the **Pentacle web host's launch environment**:

```text
PENTACLE_VOICE_SPEECH_BACKEND=vibevoice
PENTACLE_VOICE_SPEECH_URL=http://127.0.0.1:7795
PENTACLE_VOICE_SPEECH_TOKEN_FILE=<same-private-credential-file>
```

Voice remains disabled unless `PENTACLE_VOICE_ENABLED=1` is also configured.
The web host probes worker readiness; the existing Voice page shows setup needed
until both speech and the assistant connection are ready. Choose Start explicitly.
Changing a shell variable does not configure an already running service. Keep the
worker URL and credential available until all local sessions have closed before
switching back to `PENTACLE_VOICE_SPEECH_BACKEND=openai`.

Both the HTTPS control address and WebRTC ICE candidate addresses must be reachable
over the private home network/tailnet. The worker uses host candidates, no public
STUN/TURN service. A working HTTPS page alone does not establish audio reachability.
If voice connection fails, check the worker's advertised interfaces, Tailscale
reachability and host firewall. Do not expose this port or enable public Funnel
to work around it. Actual wired/wireless CarPlay needs native build, entitlement,
device and network testing described in the companion documentation.

## Interruptions, permissions and recovery

Stop Speaking and barge-in cancel queued/local synthesis; they do not cancel
accepted agent work. Every utterance carries response, playback-epoch and separate
media-generation fences. Old chunks cannot resume after a newer interruption.
One model handles synthesis at a time, with at most two media calls. Overload is
refused. Session recovery does not blindly repeat synthesis, commands or API calls.

Before speaking an operator question, Pentacle buffers its generated audio and
independently transcribes it through `gpt-4o-transcribe`. This adds one API
transcription for that readback. Text supplied to TTS alone cannot arm approval.
Changed words, negations, expiry or an interruption keep the question unarmed and
direct you to answer on your phone. Matching text and completed audio transport
still cannot establish that a person heard it. Existing later-turn binding,
one-use scope checks and biometric lifecycle consent remain required.

Verification has a 10-second deadline; held audio expires in 12 seconds. Synthesis
has a 45-second deadline and 40-second audio cap. A stuck owned model receives
cancellation, then is terminated after two seconds if needed. The worker becomes
unready and closes media calls; explicitly restart it after checking its logs.
It never restarts or kills a different service. Agent work remains on the server.

## Optional 1.5B integration

Microsoft's [current original TTS instructions](https://github.com/microsoft/VibeVoice/blob/main/docs/vibevoice-tts.md)
disable the original 1.5B inference distribution. Pentacle does **not** bundle a
working 1.5B runtime or install a community replacement. This option requires your
own compatible, independently qualified local synthesis service. It is unsuitable
as the default conversational setup until that service is qualified.

The service must implement the authenticated health/PCM WebSocket contract in
[the protocol](../process/work/in_progress/pentacle__vibevoice_speech/_artifacts/protocol.md).
Set the worker's model to `external-1.5b` and configure:

```text
PENTACLE_SPEECH_EXTERNAL_URL=http://127.0.0.1:<service-port>
PENTACLE_SPEECH_EXTERNAL_TOKEN_FILE=<separate-private-service-credential>
PENTACLE_SPEECH_EXTERNAL_REVISION=<operator-pinned-model-revision>
```

No built-in 0.5B model starts in this mode. The service must report exactly
`microsoft/VibeVoice-1.5B`, the configured revision and 24 kHz mono PCM16, and pass
a synthetic readiness request. Wrong model/format, missing service or unconfirmed
cancellation means unavailable; nothing silently switches to a different model.
Pentacle closes its connection on failure and never kills the external process.
A protocol fixture pass does not qualify any actual 1.5B implementation.

## Developer checks

```sh
node --test test/voice_local_speech.test.js test/voice_companion_server.test.js \
  test/voice_companion_transport.test.js test/voice_companion_browser.test.js
cd voice-worker
"$HOME/.local/share/pentacle-speech/venv/bin/python" -m unittest -v test_worker test_external
```

The worker checks use real loopback HTTP/WS/WebRTC and injected synthetic speech.
They do not require models, microphone or provider access. `smoke.py` checks actual
local model inference separately. Source checks do not replace live provider,
native SDK, locked-phone/CarPlay or noisy-car accuracy testing.
