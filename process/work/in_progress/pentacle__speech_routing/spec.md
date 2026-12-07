---
id: spec_pentacle__speech_routing
title: Local-first STT and TTS with cloud fallback
type: spec
status: in_progress
canonical: false
created_at: '2026-12-06'
updated_at: '2026-12-06'
source_path: work/in_progress/pentacle__speech_routing/spec.md
machine: local
owner: maintainer
tags:
- pentacle
summary: Separate speech services from conversation reasoning and route each capability
  independently.
related:
- work_pentacle__speech_routing
- spec_pentacle__voice_companion
- spec_pentacle__vibevoice_speech
---

# Local-first STT and TTS with cloud fallback

## Goal and authority

The user approved separate Mac-hosted speech-to-text (STT) and text-to-speech
(TTS) services, preferred independently when healthy, with automatic OpenAI cloud
fallback. Pentacle on the home server owns conversation reasoning through the
OpenAI API, authenticated client sessions, canonical task dispatch and receipts.
Existing Claude/Codex task agents retain their configured rights and providers.
The user builds/operates the Mac inference service; Pentacle owns its API client,
routing and media transport. This turn authorizes planning documents and review,
not product implementation, credentials, paid calls, deployment, push or merge.

Planner: root; independent spec QA required by AGENTS.md. Proposed execution
owner: one commissioned Pentacle server lead after spec acceptance and an explicit
implementation instruction. The Mac inference owner is the user. No coordinator
or additional implementation lane is needed until a concrete shared dependency
requires it. QA tuple: codex / gpt-6.2-sol / medium, independently selected for
cross-service contracts and failure handling under the repository operating profile.

## Tracking and existing evidence

Intended/actual repository: Pentacle, origin https://github.com/Suyogry/pentacle.git,
checkout pentacle-voice-companion, branch feat/voice-companion. Readbacks match.
Planning base HEAD b138e12bf3b35bafed10fd5932357b77a0d200a4; merge-base origin/main
593909f923f8655eb6dbb99166cde1a8af06473a. Original main and live installation
are outside this planning mutation scope. Mobile source baseline is
6d672bc08433ed2e4a93ed1058fd47f255a62565 in pentacle-mobile/feat/voice-companion.

The current voice source passed independent repair QA, 84 focused Node and
17 worker checks, supported npm default gate (268 files) and the web gate.
Those receipts establish the existing source inputs only, not this planned design.
Actual VibeVoice MPS synthesis/cancellation was measured; native SDK, live API,
actual CarPlay and noisy-car voice accuracy are still unqualified. Raw receipts
remain private outside the source tree.

Known prerequisite: web host and worker currently both default to port7795.
Fix worker default and matching Node fallback/docs to7798 in the existing owned
voice work before setup acceptance. Preserve explicit overrides and validate the
actual configuration entry points plus simultaneous owned socket bindings.

## Current behavior and required change

server/voice_realtime.js combines recognition, conversation and cloud audio in
OpenAI Realtime. server/voice_local_speech.js substitutes local VibeVoice output,
but still sends microphone PCM to OpenAI Realtime for recognition/conversation.
VoiceProvider selects one combined backend. The Python worker owns WebRTC plus
in-process VibeVoice inference; its HTTP interface is loopback-only. These are
not independent STT/TTS OpenAI-compatible adapters or a remote Mac router.

The new path must remove that coupling. Use a chained home-server pipeline:
WebRTC media -> local endpointing -> selected STT -> committed user turn ->
OpenAI text conversation/tool adapter -> existing canonical Pentacle controller ->
selected TTS -> home WebRTC playback. Mac services return audio/text only and
receive no task-dispatch or daemon authority. Phone/browser/CarPlay use the
existing authenticated home host and remain passive media/control clients.

## Service contract and configuration

The normative Mac handoff is [_artifacts/mac_service_contract.md](_artifacts/mac_service_contract.md).
Version1 requires ordinary OpenAI-compatible HTTP transcription and streaming
speech synthesis, plus an authenticated readiness extension. Streaming microphone
transport does not imply incremental STT model inference: version1 submits one
completed utterance to STT. Partial streaming STT can be negotiated as a later
capability without changing task authority; it is not claimed in the first release.

Use voice-specific profiles, not global OPENAI_BASE_URL. Each STT/TTS local/cloud
profile has base_url, model, credential-file reference, timeouts and supported
formats; local profiles also pin expected_revision and a qualification receipt; TTS also has its voice label. Reasoning has a separate OpenAI profile.
The same schema supports different credentials/model names on Mac and cloud.
Only the selected provider's credential is attached. OpenAI API keys never go to
Mac, clients or logs; Mac keys never go to OpenAI. Cloud API origin is pinned.
Local services require an operator-enrolled private HTTPS origin. Before attaching
a credential, resolve the approved name through the transport's actual resolver,
require every eligible address to be in that profile's enrolled private address
set, and pin the chosen address for this connection (no second unvalidated DNS
lookup). Verify TLS chain and hostname against the approved origin before sending
HTTP headers/body. DNS rebinding, an unapproved peer or wrong certificate fails before any
credential-bearing request. A redirect response from the initially approved origin
is terminal and never followed; no credential is sent to a redirect destination. Preserve hostname/SNI while pinning
the connection address. Disable ambient HTTP(S)_PROXY/ALL_PROXY behavior for these
calls. Version1 permits only direct enrolled HTTPS for remote speech: no arbitrary
proxy, CONNECT gateway, SSH tunnel or HTTP Mac URL. A Mac-side TLS reverse proxy
is part of the enrolled service origin; its operator owns downstream loopback
binding and tests. Existing home media worker loopback HTTP remains a separate
private internal boundary. Explicit proxy/tunnel support would require a reviewed
transport enrollment/peer-identity contract, not only a hostname whitelist.
Reject userinfo/query/fragment API base URLs and all redirects. No browser, model
tool argument or transcript can choose a destination or rewrite a profile.

Mac must be awake/reachable; an open browser connection is not service discovery.
Use configured endpoints first, not network scanning. A private HTTPS endpoint
supplies reachability under the enrolled origin/peer checks above. Inference and model choice
stay entirely in the user's separate service. No mandatory Torch, Transformers,
Diffusers, model downloads or GPU on the home server for this new path.

Feature stays optional/default off. Within enabled routed mode, stt and tts each
use local-first plus cloud fallback, as requested by the user. cloud-only and
local-only are explicit optional policies. No repeated fallback permission prompts.
Display the selected route and disclose that cloud fallback sends audio/text to
that configured provider. Clearly disclose that the speaking voice is AI-generated
before enabling output in browser/native setup; this is information, not an extra
per-turn approval prompt. Missing cloud configuration disables that fallback;
it does not repurpose subscription OAuth credentials or silently select a model.

## Turn authority, endpointing and conversation

Keep the existing browser/native WebRTC/audio lease, authentication, Host/Origin
checks, canonical assistant stream, tool allowlist, immutable question scope,
message IDs and uncertain-receipt reconciliation. Replace provider-shaped internals
with normalized trusted media/ASR/conversation events while preserving the existing
client protocol and playback epochs. Never represent generated output as user input.

Home media transport continues bounded 24kHz mono PCM16. Endpointing runs locally
on the home server even if Mac/cloud are offline; it must not depend on an always
connected paid Realtime session. Initial detector: WebRTC VAD (webrtcvad-wheels,
pin/review the supported release at implementation), resampling a separate VAD
copy to16kHz/20ms while retaining original24kHz PCM for STT. Initial tuning is
mode1, 300ms preroll, onset3/5 voiced frames, 900ms trailing silence and60s maximum
utterance. Tune only against retained fixtures and publish measured changes.
VAD detects audio boundaries, not identity or permission. Retain existing source
AEC/noise suppression; actual car echo/quiet speech need acoustic qualification.

Use session_id + turn_group_id + utterance_id + input_epoch + attempt_id. Create
capture-ordered slots at each speech onset, before STT can return. A pending turn
group holds every potentially contributing slot until actual controller submission;
max4 utterances and60s total captured audio per group. Each slot is capturing,
recognizing-local, recognizing-cloud, final-candidate or failed. A candidate can
commit only when ALL slots in capture order have valid complete nonempty final
transcripts, no capture/recognition is unresolved, no speech is active, and the
250ms quiet dispatch grace has elapsed. Out-of-order finals cannot release a prefix.

No-onset silence creates no slot/action. Empty final text AFTER detected onset,
failed/lost/truncated/oversized capture, or unrecoverable continuation fails the
ENTIRE pending group, consumes/discards earlier candidates and asks for repetition;
it never executes an earlier prefix alone. If A says "send it" and B adds "don't"
before dispatch, failure of B cannot expose A. Do not fall back on a valid empty
STT result; fail the group. Exceeding group/utterance limits discards the group,
never splits it into automatically executed instructions. End/Mute/control loss
invalidates the group's generation and pending results. Only the winning attempt
can finalize its slot; no partial, health or generated verification input is authority.

A committed snapshot is immutable; a new onset before effect admission creates
an updated pending group revision/epoch and supersedes the old snapshot. Move
input consumption from provider response.done to group resolution: actual
canonical MUTATION admission, or acceptance of the final current no-tool reply.
Read-only status/question fetches do not close a group that may still produce a
mutation. A resolved no-tool conversation is consumed; later speech starts a new
group. Preserve original slots across intermediate tool rounds.

New speech before dispatch extends/supersedes the pending group and fences any
Responses stream already reasoning over an older snapshot. Recheck group identity,
all slot states, input epoch, current generation, quiet state, expiry and the20s
control lease immediately after every await that precedes a mutation, and again
synchronously immediately before invoking the real controller's sendCommand or
sendMessage. No await separates the last guard from that invocation. Event-loop
order defines the actual dispatch boundary. Corrections after that invocation are
new correlated follow-ups; no rollback is claimed. Persist finalized original words,
immutable group snapshot and stable task IDs before dispatch. Reconnect/fallback
never blindly resubmits accepted or uncertain work; reconcile the original receipt.
Local STT accuracy is qualified by model/revision, not inferred from API compatibility.

### OpenAI Responses and existing controller mapping

Use the OpenAI Responses API with stream:true, store:false and maxRetries0.
No upstream previous_response_id/conversation state is required; maintain bounded
home-side history plus verified task references and original function-call/result
records. Never silently truncate a permission scope to fit context. Each request
is bound to the committed group, epoch, server round ID and returned response ID.
Carry any model-required Responses output items, including encrypted reasoning
items when required, as opaque private context across tool rounds; do not expose
them as transcript or operator input. If required context exceeds the bound, stop
safely rather than silently dropping required state. The existing canonical
assistant's task ownership/permissions do not change.

Buffer streamed function-call arguments; only response.completed with complete
output, supported allowlisted tools, validated arguments and current ownership can
reach the existing controller. Completed ordinary no-tool conversation may be
spoken; incomplete, failed, stale or unsupported-tool responses cannot dispatch
or speak a task receipt. Tool-bearing response text is withheld until results are
known. Receipt/acknowledgment announcements are server-rendered from actual receipt
state; model completion alone never means task completion. Model summaries receive
verified results as data and must distinguish accepted/working/reported outcome.

Map existing controller send events into the adapter. On a completed function call,
invoke the allowlisted existing controller handler with the immutable original
finalized speech. Persist call_id, response/group identity, stable message/request
IDs and result/uncertainty before follow-up inference. Return the actual tool result
as function_call_output with its ORIGINAL call_id, then make a bounded next Responses
round with those output items. Repeated calls for the same logical effect return
its recorded receipt, not a second mutation. At most one new canonical task dispatch
per group, preserving the current controller's one-action fence; other allowed
status/question tools cannot bypass it. Every round uses the same epoch/group guard.

If connection fails after dispatch, preserve accepted/unknown state and reconcile
through the original daemon receipt. Do not replay the tool/turn to obtain a spoken
ack. Explicit new Start may restore verified context and report known status;
restored tool-result history is data, not an execution request. Late/incomplete
Responses output stays fenced. Do not automatically retry a paid Responses request.
Each turn allows at most6 Responses rounds,8 admitted tool calls,512 output tokens
per round,64KiB serialized request context and a25s total reasoning budget (10s per
round). Exhaustion returns a truthful typed limit/error with canonical text/receipts
intact, no automatic continuation or repeated task. Input slots/group max16k text
and existing bounded private journal/retention stay enforced.

## Routing and finite failure behavior

Choose STT/TTS independently. Mac health is capability-scoped with each profile's
own token; the same origin can have STT ready and TTS unavailable. The contract's
fixed health paths/fields/status and classifier are normative. Local readiness
means reachable/authenticated/loaded, supported format, configured model AND
expected_revision, declared capacity and an accepted model/revision qualification
receipt. /v1/models is not readiness proof. An unexpected revision is
qualification-needed and requires a matching new qualification/config update.
Cloud is "configured, unverified" until a user-initiated request succeeds; do not
imply paid access/quota is proven from a key or model list. No paid idle probes.

Initial local readiness TTL5s and probe deadline1s. Unready/absent/malformed
capability health skips only that capability.2 transient request failures within30s
open its circuit15s. No local inference while open; after the hold,3 successful
compatible authenticated health probes at least5s apart re-enable local on a later
turn boundary. Setup-needed from bad auth/contract clears only after a configuration
revision change followed by a good probe, or3 fresh compatible authenticated probes
showing the service-side setup was corrected. Re-read credentials for probes;
never reuse another profile's secret. Probe retry continues at5s when a local
service is configured; credentials/mismatched revisions are not paid inference.

Each logical STT request has at most2 attempts: local then one cloud, never raced.
Local total deadline3s, cloud total deadline12s, overall15s; use remaining budget
rather than restarting clocks. Keep identical bounded original audio through
fallback; attempt/generation fencing rejects a late local success after cloud
selection. SDK, HTTP and model retries are disabled. Valid empty text after onset
fails the group; no cloud retry. Use the contract's classification precedence:
explicit refusal and quota exhaustion are terminal, busy/temporary unavailable
and transport timeout/truncation permit one authorized fallback. Complete invalid
success JSON/audio, unknown error codes and invalid input are protocol/input errors,
not an invitation to provider-hop. Auth failure marks local setup-needed but may
select the separately authorized cloud profile. Both-fail returns a repeat request
and zero task dispatch. Recovered local routes are not adopted mid-group.

Normal TTS uses stable reply_id + segment_id + generation + provider_attempt.
Completed text becomes at most8 sentence segments per turn, each up to400chars,
total1600chars. Use one active generation request per client and one next text
segment queued; no extra speculative synthesis request. Audio from completed
segments may queue only within the shared2s PCM ceiling. A readback is one whole
immutable segment even if longer than400chars. Local first-byte1.5s, cloud first-
byte3s, each no-byte stall2s; each attempt45s maximum, shared reply wall deadline60s
from first synthesis attempt and generated reply audio total40s. At most2 provider
attempts per normal segment and no more than16 TTS attempts per turn. Session caps:
120 logical STT requests (including verification),120 logical TTS segments (including
readback regeneration),120 Responses requests and120 user groups; all also obey
profile/global request admission and remaining session duration. Limits are checked
before effects and include failed/aborted attempts. No new paid work after terminal
cloud quota/refusal or a per-turn/session limit until a genuine new permitted turn
or an explicit operator configuration/quota recovery, as appropriate. An explicit
policy refusal closes that logical request only, never causes a fallback, and does
not prohibit unrelated later user turns. Cloud quota exhaustion instead marks
that cloud profile blocked until explicit operator retry/configuration change or
verified account-side quota recovery; never probe its recovery through paid idle
inference or automatically retry it every turn. Healthy local capabilities can
continue, subject to the separately available conversation provider.

Failure before playback can fall back once for that segment. After partial playback,
first invalidate/fence old-generation queued, prefetched and already-dequeued output
at the last media-send admission check; abort its HTTP source; only then restart
that interrupted sentence once via cloud under a new generation. A few words may
repeat; completed sentences and controller effects never replay. Adopt cloud for
the remaining segments of that reply/turn; do not try local again for each sentence.
Never play mixed generations. A failed/truncated Mac encoder must abort the HTTP
stream; a clean short even-byte EOF is indistinguishable from success to the client,
so contract conformance must exercise server-side failure/aborted-transfer behavior.
Terminal quota/refusal/malformed output/exhaustion or cloud failure stops that reply,
clears/fences its queued audio and displays "Speech unavailable; read the reply";
canonical text, task receipts and accepted work survive. No automatic paid restart.
Stop/Barge-in/End invalidates all old output and queued segments regardless of route.

Preserve max2 calls,6 starts/min,30min session,5min idle and authenticated control
lease. Input max60s, STT upload3MiB, global raw-audio buffers16MiB, input backlog1s,
playback queue2s. Capacity refusal starts no cloud request. Raw audio is memory-only,
erased after commit/terminal failure/End; no automatic microphone restart. Metrics
record route/model/revision/reason/latency/IDs, not credentials/audio. Provider
usage and estimates are distinct; request ceilings are not exact dollar caps.
Cloud budget controls/alerts are configured separately from this routing policy.

## Spoken decisions

Preserve question digest/producer/original expiry, one-use answer, later-turn and
current-daemon-state checks; biometric lifecycle consent remains separate. Bind
question_id + digest + session + presented input epoch + readback generation +
held-audio ID through synthesis, isolated STT verification, release and drain.
Generate/buffer the COMPLETE canonical prompt as one utterance. Its waveform is
never an operator-input slot and its expected wording is not supplied to STT.

T0 is successful complete synthesis/valid audio EOF. Start the independent10s
verification budget and12s unreleased-held-buffer TTL at T0; synthesis has its
separate bounded request/reply deadline. Local/cloud verification attempts must
fit the SAME10s budget. A mismatch/empty transcript, policy refusal, expiry,
changed question or user Stop/End/Mute/Barge-in is terminal for that readback;
never try recognizers repeatedly until one agrees. Eligible transport failure may
use the single configured fallback. Release requires exact semantic-preserving
transcript match, all tuple identities current, no capture/speech, live control
lease and enough ORIGINAL question lifetime for known duration+1s margin. Check
these again after every await and immediately at release; never extend the expiry.
The held TTL stops governing once release is accepted; bounded playback duration,
reply deadline and original question expiry then govern retained playing audio.

Verification/release/queued audio do NOT arm permission. Only a dedicated successful
playback-completed/drained event with normal valid EOF and every frame transmitted,
matching all tuple identities, no clear/cancel/fault/stale generation and a still-
live lease/question can arm. A generic stopped/cleared event is never completion.
Map existing output_finished to this success event only. Recheck expiry/digest/
epoch/control lease at drain and after awaits before submitting a later answer;
answer epoch must be strictly later than armed epoch. Completed transport does not
prove human hearing. Persist the one-use bound answer before its canonical effect.

After an eligible provider/transport failure, allow at most ONE whole-readback
regeneration per decision within the original expiry/reply/call budgets. Invalidate
all old proof and queued audio first; use a new generation and repeat full synthesis,
independent verification and full playback. Never stitch scopes/segments or retry
after user interruption, mismatch, policy refusal or changed/expired question. If
remaining time is insufficient or the retry fails, leave unarmed and direct the
operator to the phone answer path. Every regeneration counts against session/
turn STT/TTS limits; earlier asynchronous results cannot reopen the decision.

## Ordered implementation waves

0. Close the known port collision in the existing voice work with a focused
   entrypoint/coexistence check. Record final baseline/gates; do not deploy it.
1. Contract + cloud reference path (first execution packet): freeze the Mac contract
   and normalized event/state types; write contract fixtures and test IDs; split
   media transport from inference; add local endpointing/turn fencing; implement
   OpenAI Responses + cloud STT/TTS adapters; exercise complete cloud-mode media
   with fake OpenAI endpoints and the actual controller. Reuse client protocol and
   task receipts. No live provider/mic calls during fixture development.
   Exit: actual controller receives one effect for a valid final group; no effect
   for failed/out-of-order corrections, unsupported/stale/incomplete Responses,
   stopped readbacks; function_call_output keeps original call_id and receipt.
   New Start after uncertain dispatch reconciles without replay. No-tools reply,
   media cancellation and provider-deadline/round-limit fixtures must pass.
2. Independent local routing: implement per-capability readiness/circuits, private
   endpoint validation, local STT/TTS adapters and bounded fallback. Use a separate
   real HTTP/streaming service simulator implementing exactly the user's contract.
   Run four route combinations, sleep/disconnect, partial-stream and recovery
   negatives before integrating the user's Mac. Exit: one winning final transcript,
   no credential at denied peers, no mixed-generation output, bounded calls and
   no extra controller effect after failover; replay the Wave1 authority chain
   jointly with the router. Review this wave before execution.
3. UX and integration: show Local/Cloud/Unavailable separately for listening and
   speaking, actionable profile errors and latency warning, bounded route history,
   optional advanced config. Test actual browser and existing native protocol;
   change native source only for a demonstrated needed additive field. Integrate
   user's Mac service against the same contract tests. No installed app assumption.
4. Release qualification: freeze source; independent final QA; required supported
   default npm/web/native gates and cross-service fixtures; actual OpenAI project
   access, Mac/phone and CarPlay acoustic/failover validation. Publish to the
   personal fork via reviewable feature commits/draft PR, no auto-merge. Activation
   is a separate reviewed deployment step with installed preimage/rollback/readback.

The new path replaces the unpublished combined Realtime/local-SDK path once its
consumer inventory and integrated tests establish cutover. Reuse its tested media,
store/controller and auth pieces; retire obsolete provider adapters and home-host
VibeVoice SDK/model-install dependencies with their owned consumers. Do not delete
user Mac services, models, caches or shared credentials. Keep a pinned rollback
commit; no duplicate orchestrator and no unsupported legacy mode without a consumer.

## Validation and acceptance

- Planning: independent spec/contract review; validate metadata/links. No runtime
  gate results are claimed from a planning document.
- Contract: standalone Mac-compatible simulator and reusable client test suite for
  readiness, transcription multipart fields, exact final text, raw PCM framing,
  arbitrary byte/chunk splits, model/voice selection, errors and abort cleanup.
- Router: all four local/cloud combinations; one capability missing/slow/auth
  failure; false readiness; Mac sleep/network partition; late success/duplicate
  callback; circuit hysteresis; valid overrides; no cloud on silence/refusal or
  after capacity/quotas; at most one fallback; never leak one provider's credential
  to another or accept redirected/non-approved endpoints.
- Authority/media: actual controller + real loopback HTTP/WS/aiortc through the
  whole chain; fragmented speech/long pauses, a late negation before dispatch,
  timeout/new speech races, End/Mute, barge-in, overflow, cancellation, stable
  receipt recovery and no duplicate commands. Partial/playback/verification data
  are not operator input. Keep existing scoped permission adversarial tests.
- Accuracy: versioned held-out set of at least40 human-labelled utterances,
  at least20 critical scope/negation/number/target-correction cases plus short
  yes/no, accents, silence and noisy speech. Label expected intent and exact
  critical restrictions before running local/cloud models. Require100% critical
  restrictions preserved, zero false dispatch on negative cases and at least95%
  intent correctness, with local intent correctness no worse than the cloud
  baseline on this set. Report WER separately, not as the authority oracle.
  Synthetic fixtures establish pipeline behavior; real-speaker/car qualification
  remains separate. Missing/mismatched model revision or any critical miss blocks
  automatic local selection for that deployment until a new qualified result.
- Performance: at least20 warm short non-tool turns. Gateway metric uses one
  monotonic clock from the last voiced INPUT sample (before endpointing) to first
  non-silent output frame admitted to WebRTC, including VAD hold, grace, STT,
  reasoning and TTS. Version1 gate: median<=2.5s and p95<=4s on the qualified LAN
  setup;1.5s median is a stretch target, not a hidden release bar. Separately record
  true client/device/acoustic end-to-end latency on an instrumented client/recording,
  plus cold start, failover and WAN/CarPlay results; gateway send is not proof of
  audible playback. A missed gate permits one measured tuning checkpoint; a
  remaining miss leaves the affected route/mode unqualified and disabled for
  automatic selection. A weaker release bar needs an explicit recorded user
  decision, never a relabelled pass or endless rewrite.
- Existing regressions: supported gate_env npm-test and web-gate, both builds,
  focused voice/media tests and mobile checks affected by actual changes. Run the
  final required gates on the final candidate; reuse only unchanged scoped proof.
- External gates: actual Mac implementation supplied by user, provider access,
  native SDK/signing/entitlement, locked-phone routes and real car/noisy speech.
  Keep them in the active parent goal when unavailable; source/fixture acceptance
  does not establish deployment or satisfy these gates.

External gate ownership: user supplies the Mac endpoint/model revision and
credential file through private configuration, then runs the shared contract suite;
Pentacle lead integrates it. User/project owner supplies OpenAI project access
(privately, never a key in chat); lead runs bounded authorized API tests after
fixture readiness. User/mobile maintainer supplies full Xcode, signing and CarPlay
entitlement/device; mobile lead builds and verifies the first screen before any
physical test request. User participates in actual phone/car speech/interruptions;
lead retains configuration-bound acoustic/route/latency evidence. None blocks
contract/fixture development; all remain active external acceptance before live
CarPlay qualification. No recordings, credentials or paid calls in this planning turn.

No routing rollout is complete until the local-ready and Mac-unavailable journeys
both work, accepted tasks survive audio loss, and stopping voice releases owned
resources. No merge/deploy is authorized by this planning packet. Before a later
activation, close and verify all old audio sessions, capture installed/config
preimages and prove rollback with zero active new calls; never replay prior tasks.

## Checkpoint

Execution commissioned by the user on 2026-12-06 (Claude Code lead, in this
checkout). Readbacks before editing: toplevel pentacle-voice-companion, origin
https://github.com/Suyogry/pentacle.git, branch feat/voice-companion, merge-base
origin/main 593909f923f8655eb6dbb99166cde1a8af06473a, HEAD
b138e12bf3b35bafed10fd5932357b77a0d200a4 (also the pinned rollback commit). The
prior Codex lead's implementation turn ended at context compaction without edits.

Wave 0 (source, uncommitted): worker default and Node fallback/docs moved to 7798;
explicit overrides unchanged. RED on b138e12b and GREEN with the reviewer's
default-setup harness; new Node and Python entry-point tests fail on the old
default (negative control); actual web host (7795) and worker main (7798) bound
simultaneously, then both released. Private bundle speech-routing-impl-20261206,
wave0-*.log. Full supported npm gate is due on the committed candidate.

Wave 1 (source, uncommitted, implemented): media-only home worker
(voice-worker/worker.py, endpoint.py; aiohttp/aiortc/webrtcvad only) and Node
cloud reference chain (server/speech/{contract,openai,turns,conversation,media,
speaker}.js, server/voice_pipeline.js, rewritten voice_companion.js and config).
The Realtime/home-VibeVoice modules, assets and tests are removed; b138e12b is the
rollback. Focused gates on worktree diff sha256 5310891e...: Node22 speech_core +
voice_companion_server + browser 64/64; worker 14/14 in the media-only Python3.13
venv, including a cross-process real WebRTC turn against the real Node controller
and a fake OpenAI origin. Negative controls (wave1-negative-controls*.log) catch
every admission/guard fence; "end invalidates recognition" is redundant with the
closed flag and recorded as such. Evidence: private bundle
speech-routing-impl-20261206 (wave1-identity.txt, wave1-node.log,
wave1-worker.log). No live OpenAI request, Mac service or device was exercised.

Next action: commit the Wave 0+1 candidate on feat/voice-companion (user approval),
run the full supported npm gate and web gate on that commit, then independent
Wave 1 implementation review. Wave 2 (local routing, circuits, Mac contract
simulator) is reviewed before it starts.
