# Wave 2a execution packet: protocol-typed HTTP speech routes

Scope: the `openai-http` half of Wave 2 in [spec.md](../spec.md). Realtime
WebSocket (2b), conversational experience (3), UI (4) and live runs (5) are out of
scope. The spec sections "Service contract and configuration", "Routing and
finite failure behavior", "Conversational experience → Speech protocols and
providers" and the [Mac contract](mac_service_contract.md) are normative; this
packet fixes the implementation shape, the bounds left open there, and the test
plan. Revision 2 answers the independent review of revision 1
(review-wave2a-plan.md, B1-B16 and A1-A10).

Baseline: feat/voice-companion at 8c949a33 (Wave 1 accepted as 4a214ec2, plus the
tracked follow-ups f047e1fa and 8c949a33).

## 1. Configuration

`PENTACLE_VOICE_SPEECH_PROFILES` names a private JSON file (0600, owner-owned,
at most 64KiB, read only at host start). Without it, Wave 1 behaviour is
unchanged: the `PENTACLE_VOICE_CLOUD_*` variables define one cloud STT and one
cloud TTS profile on the OpenAI origin with the OpenAI credential. With it, any
`PENTACLE_VOICE_CLOUD_STT_MODEL`/`_TTS_MODEL`/`_TTS_VOICE` variable present is a
startup error (`voice_speech_profiles_conflict`); the reasoning variables stay.
Any schema error fails closed at startup.

```json
{
  "version": 1,
  "policy": { "stt": "local-first", "tts": "local-first" },
  "profiles": [
    { "id": "mac-stt", "capability": "stt", "route": "local", "protocol": "openai-http",
      "base_url": "https://mac.example-tailnet.ts.net/v1", "model": "local-stt",
      "credential_file": "/private/path/mac-stt.token", "error_dialect": "contract",
      "enrolled_addresses": ["100.101.102.103"], "ca_file": null,
      "expected_revision": "operator-pinned-revision",
      "qualification_receipt": "/private/path/mac-stt.receipt.json" },
    { "id": "openai-stt", "capability": "stt", "route": "cloud", "protocol": "openai-http",
      "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini-transcribe",
      "credential_file": "/private/path/openai.key", "error_dialect": "openai" }
  ]
}
```

Rules, all enforced at load (each has a refusal fixture):
- `policy` per capability: `local-first`, `cloud-only` or `local-only`; at most
  one local and one cloud profile per capability; `cloud-only`/`local-only` need
  the named profile. `local-first` without a cloud profile is accepted with cloud
  fallback disabled and reported in status, as the spec requires.
- `base_url`: `https:`; no userinfo, query or fragment; path exactly `/v1`;
  host lowercased, one trailing dot removed, non-ASCII hosts refused (use the
  punycode form). Cloud hosts may not be IP literals. A local host may be an IP
  literal only if that address is enrolled.
- `id` `^[a-z0-9][a-z0-9-]{0,31}$`; `model`/`voice` use the Wave 1 name pattern;
  `voice` required for TTS, forbidden for STT.
- `protocol` must be `openai-http`; `openai-realtime-ws` is refused with
  `voice_speech_protocol_unsupported` until 2b.
- `error_dialect`: local must be `contract`; cloud must be `openai` (required
  for `https://api.openai.com`) or `generic` (401/403 auth, 402/429 quota, 5xx
  unavailable, anything else protocol).
- Local profiles require `enrolled_addresses` (1-8 IP literals, canonicalized at
  load), each private: 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7, or
  loopback (127.0.0.1, ::1) for a service on the same host. Local profiles also
  require `expected_revision` and `qualification_receipt`; `ca_file` is optional
  (PEM, at most 64KiB, trusted for that profile only, replacing system roots).
- Cloud hosts are resolved right after the synchronous load (DNS is asynchronous);
  until every cloud host passes, voice reports not ready and no session can start.
  Any forbidden address keeps it that way, with `voice_speech_cloud_private_address`.
  A temporary DNS failure is retried every 10s for at most 5 minutes with status
  reason `voice_speech_cloud_dns_pending`, then `voice_speech_cloud_dns_failed`
  until restart.
- Credentials: each credential is bound to exactly one origin (scheme, host,
  port). Identity is the file's realpath plus (dev, ino) plus a SHA-256 of its
  contents. Refused at load, and re-checked on every read: the same identity or
  identical contents on two origins, including the reasoning key file and the
  `OPENAI_API_KEY` environment value. The environment key is usable only by
  profiles on the OpenAI origin. Files must be 0600 and owner-owned (existing
  check, now applied after realpath).
- Unknown keys are errors.

## 2. Transport (`server/speech/transport.js`)

One request function for every speech profile and for reasoning: the Wave 1
OpenAI adapters (`OpenAISpeech`, `OpenAIResponses`) stop using global `fetch`.
Invariant: never the global agent or `fetch`; each request uses `agent: false`,
so no socket is shared across profiles and no ambient proxy (`HTTP(S)_PROXY`,
`ALL_PROXY`, `NODE_USE_ENV_PROXY`) is ever applied.

Address policy, applied before any byte is written:
- Resolve with `dns.lookup(host, {all: true})` before connecting. The connection's
  custom `lookup` returns only that validated list, honouring `options.all`: the
  array form when `all` is true, `(address, family)` otherwise. IP-literal hosts (for
  which Node never calls `lookup`) go through the same policy function before
  `https.request`.
- Canonicalize every address: unwrap IPv4-mapped IPv6 (`::ffff:a.b.c.d`), then
  compare with `net.BlockList`.
- Cloud forbidden set: 0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12,
  192.168/16, 224/4, 240/4 (incl. broadcast), ::/128, ::1/128, fc00::/7,
  fe80::/10, ff00::/8, 64:ff9b::/96 (NAT64) and 2002::/16 (6to4). Any forbidden address in the answer fails the request
  (`voice_speech_peer_refused`), not just the chosen one.
- Local: every returned address must be in the profile's enrolled set.
- Only validated addresses are returned to Node. There is no second lookup.
- `servername` and the Host header are the configured host, so SNI and hostname
  verification use the approved name. `ca` is the profile CA when set, otherwise
  system roots. `rejectUnauthorized` is always true.

Other rules:
- Any 3xx is a protocol failure. The body is not read beyond 4KiB and the
  location is never followed.
- Headers, including the credential, are written only after lookup policy and
  TLS verification succeed. The fixtures assert this server-side: the peer
  receives no bytes.
- Response bodies stream with the existing bounds (`boundedBytes`, PcmFramer).
  The caller's signal destroys the request and socket.

Test seam: the transport constructor (module API only, never configuration or
environment) accepts a resolver function (name → addresses), a trust anchor and
`testCloudAddresses`, an extra allowed set used only by cloud happy-path
fixtures. The address policy itself always runs. The pinning, private-address
and redirect fixtures never use `testCloudAddresses`. One fixture proves no
configuration file or environment variable can set any of these.

Wave 1 fixture migration: test/speech_core.test.js and
test/voice_companion_server.test.js move from plain `http://127.0.0.1` fake
origins to an HTTPS loopback server with the test CA. A named `example.test`
host is resolved by the injected resolver to 127.0.0.1 and admitted through
`testCloudAddresses`. No assertion is removed or weakened, including the
redirect test.

Test CA: created per test run with the system `openssl` into a temp directory
and removed afterwards. If `openssl` is missing, the suite fails as a setup
error naming it. It is never skipped.

## 3. Readiness and circuits (`server/speech/readiness.js`)

Probe loop, owned by the companion: one per local profile. It starts only when
voice is enabled with a profiles file, is cleared on host close, and takes an
injectable clock and scheduler in tests. Fixed rate: a probe starts every 5s
from the previous start, with a 1s deadline and a 16KiB cap, against
`GET /health/ready/<capability>`, using the profile credential and transport.
Probes never run inference and never touch cloud profiles.

Ready record, all required: protocol `pentacle-speech/1`; matching
`capability`; `ready: true`; `model` equal to the profile model; `revision`
equal to `expected_revision`; `max_concurrent_requests` an integer ≥ 1.
- STT also needs `input_formats` containing `wav-pcm16-mono-24000`,
  `max_audio_seconds` ≥ 60, and `last_warmup_ms` a finite number ≥ 0.
- TTS also needs `voices` containing the profile voice, `output_formats`
  containing `pcm16le-mono-24000`, `streaming_output: true`, and
  `last_warmup_first_byte_ms` and `last_warmup_real_time_factor` finite ≥ 0.
- Optional capability fields (`protocols`, `verbatim_tts`,
  `incremental_text_input`, `emotion`) are validated against the contract
  bounds and stored as untrusted display data. Nothing in 2a acts on them.

Receipt gate (static, read at load, independent of probes): a local profile
without a valid receipt is `unqualified` for the life of the process and is
never probed into use. Receipt (JSON, 0600, at most 16KiB):
`{"receipt":"pentacle-speech-qualification/1","capability","model","revision",
"origin","enrolled_addresses","contract_suite":"pass","accuracy":{...}|null,"created_at"}`.
Capability, model, revision, origin and the canonical enrolled set must equal
the profile. STT also requires `accuracy` with: `set_version`;
`utterances` ≥ 40; `critical_cases` ≥ 20; `critical_preserved: true`;
`false_dispatch: 0`; `intent_rate` ≥ 0.95; and `intent_rate` ≥
`cloud_intent_rate`. The contract suite writes `accuracy: null`, so a local STT
profile is never auto-selected until the accuracy run (Wave 5 data) completes.
TTS needs only `contract_suite: "pass"`.

Probe outcome classes:
- `good`: valid ready record.
- `not_ready`: HTTP 200 with `ready: false` and an allowed reason.
- `transient`: timeout, connection refused or reset, TLS handshake failure,
  503, 429 without a quota code.
- `setup`: 401, 403, 404, 3xx, peer refused, oversize, malformed or wrong
  identity, model, revision or format, or a 429 with a quota code.

Request outcome classes (from real STT or TTS calls): `success`, `transient`
(busy, unavailable, transport), `setup` (auth), `quota` (local quota code),
`terminal` (policy, input, protocol, empty). The last has no state effect.

States: `unqualified` (static, absorbing), `setup_needed`, `circuit_open`,
`stale`, `not_ready`, `ready`. Precedence when several apply: unqualified >
setup_needed > circuit_open > stale > not_ready > ready.

| From | Input | To |
| --- | --- | --- |
| any but unqualified | probe `setup` or request `setup`/`quota` | setup_needed (good-probe counter 0) |
| setup_needed | probe `good` | stays until 3 consecutive good probes whose start times are each ≥ 5s after the previous counted one; then ready |
| setup_needed | probe other | stays, counter reset to 0 |
| ready / stale / not_ready | request `transient` | counted; the second within 30s (per profile, across sessions) opens circuit_open for 15s |
| circuit_open | any probe during the hold | ignored |
| circuit_open, hold over | probe `good` | 3 consecutive good probes ≥ 5s apart, then ready; a probe `transient` or `not_ready` resets the counter; `setup` → setup_needed |
| ready | probe `not_ready` | not_ready |
| not_ready | probe `good` | ready |
| ready / not_ready | probe `transient` | stale (not counted toward the circuit) |
| stale | probe `good` | ready |
| ready | no good probe completed within 6s (interval plus deadline) | stale |

Local is selected only in `ready`, and the state is shared by all sessions of
the host. Losing readiness (any state other than `ready`) applies immediately:
every new local attempt, in any session, mid-group or mid-reply, re-checks the
state first and goes to cloud (or fails, under `local-only`) instead.
Regaining readiness applies only from the next STT group or reply; local is
never re-adopted mid-group or mid-reply (section 4).

Quota: per profile, in the router. A cloud profile becomes `quota_blocked` until
host restart. A local quota code makes the local profile `setup_needed`. The
pipeline asks the router whether a capability has any eligible route. Status
reports `voice_cloud_quota_exhausted` only when a capability has none, and a
healthy local route keeps working while the cloud profile is blocked.

## 4. Router (`server/speech/router.js`)

`transcribe(audio, { group, signal, budgetMs })`, `synthesize(text, { reply,
signal, firstByteMs?, ... })`, `eligible(capability)` and `route()` for status.
`group` and `reply` are opaque identities supplied by the pipeline.

STT:
- Route snapshot per group: at the group's first transcription, local is
  eligible only if it is `ready` then. Within the group local can be dropped
  (after a failure, or whenever the shared state is not `ready` at a new
  attempt), never added.
- At most 2 attempts per logical request: local then cloud, never raced.
- Budget: overall = min(15s, `budgetMs`); local ≤ 3s, cloud ≤ 12s, both within
  the remaining overall budget. A cloud attempt is not started with less than
  1.5s left.
- Readback verification passes `budgetMs` = 10s from T0, so both attempts fit
  the spec's single 10s verification budget.
- The same bounded audio buffer is reused across attempts.
- Fallback only on busy, unavailable, transport, or local auth (which also
  makes local `setup_needed`). Terminal: policy, quota, input, protocol, empty
  text.
- A late local result after cloud selection is discarded by attempt identity. A
  second completion of the same attempt (duplicate callback) is ignored.
- Capacity refusal or a quota-blocked profile starts no request on that profile.

TTS:
- Route chosen once per reply at its first segment: local if `ready`, else
  cloud. Each later local segment re-checks the shared state and moves the
  reply to cloud if it is no longer `ready`.
- Limits: local first byte 1.5s, cloud 3s; stall 2s; attempt 45s; reply 60s;
  audio 40s; at most 2 provider attempts per segment and 16 per turn.
- Failure before any audio of a segment was sent: one fallback for that
  segment, and the reply adopts cloud from then on.
- Failure after partial playback uses a reply-internal re-fence:
  `Speaker.refence(reply)` advances the generation, clears the link, aborts
  only the failed segment's source, and keeps reply ownership, budget and drain
  bookkeeping. The sentence then restarts once on cloud under the new
  generation, and the reply continues on cloud.
  - Completed sentences are not replayed.
  - A user Stop, barge-in or End during the restart still wins: `interrupt()`
    supersedes any re-fence, and the reply ends as interrupted.
- Readback: one whole segment. A local failure becomes the existing single
  regeneration, routed to cloud when the class is eligible.

Counters: session caps count logical requests as the spec states (120 STT
including verification, 120 TTS segments including readback regeneration, 120
Responses, 120 groups). Attempts are bounded per request as above. Every
attempt, including failed or aborted ones, counts toward its request's
attempt bound.

## 5. Status

`status()` adds, per capability:

```
{ policy, route: "local" | "cloud" | "unavailable",
  local: { state, model, revision, declared, verified } | null,
  cloud: { state: "configured_unverified" | "verified" | "quota_blocked", model } | null,
  fallback: true | false }
```

No credentials, addresses or receipt contents. `declared` fields are untrusted
display strings for Wave 4. The existing browser client keeps working on the
old fields.

## 6. Simulator and contract suite

- `test/support/speech_simulator.js` is a real HTTPS server (test CA)
  implementing the Mac contract exactly:
  - per-capability readiness;
  - transcription multipart;
  - streamed raw PCM;
  - canonical errors, auth, an exact Host check and Origin refusal.

  It has switchable faults:
  - readiness: model loading, a revision change, malformed or oversize records;
  - timing: a slow first byte, a stall, a hang on upload;
  - responses: an aborted transfer mid-stream, a clean short EOF, an odd
    trailing byte, a redirect;
  - access: an accepted Origin, wildcard CORS, multipart field errors;
  - errors: 503/429/401/403, policy and quota codes;
  - lifecycle: sleep (refuse connections), recovery.

  Chunk boundaries are randomized by a seeded generator.
- `scripts/speech_contract_check.js --profiles FILE --profile ID --receipt-out PATH`
  - Uses the production config loader and transport: enrolled-address pinning,
    the profile CA and credential binding.
  - Prints the bounded request list before running.
  - Makes only those requests and never touches cloud profiles.
  - Writes a receipt with `contract_suite`, origin, enrolled addresses, model,
    revision and `accuracy: null`.
  - Its only cloud interaction is DNS resolution of cloud hosts by the shared
    loader; it sends no request to any cloud profile.
  - It is the reusable client suite: run against the simulator in CI and
    against the user's Mac by the user.
- Contract-suite acceptance: it passes the conformant simulator and fails each
  fault mode it can observe. A clean short EOF is the documented exception: it
  cannot be seen from the client and is listed as a service-side test item.

## 7. Acceptance

Fixtures use Node with real HTTPS loopback, and the actual controller wherever
authority matters. A fake clock is used for readiness.
1. Four route combinations (local+local, local+cloud, cloud+local, cloud+cloud)
   each complete a turn with one controller effect. Overrides: `cloud-only` and
   `local-only` never touch the other route.
2. Fallback classes: local busy, unavailable, transport or auth → one cloud
   attempt. Local policy, quota, input, protocol or empty → no cloud attempt.
   Capacity refusal or a quota-blocked profile → no request on that profile.
   Cloud STT quota-blocked with local ready → the session continues locally.
   Both blocked → no paid call and the status reason is set.
3. Mac sleep mid-group, a partition during upload, a partial TTS stream, and
   recovery after the circuit hold. Two sessions: session A's failures open
   the circuit (and, separately, A receives a 401), and session B's next local
   STT attempt and next TTS segment in its current group or reply go to cloud
   with no request to the local service. One capability slow: a local
   first-byte or stall deadline falls back inside the remaining budget. Assert the route of every utterance: local
   is never adopted mid-group or mid-reply. One winning final transcript.
4. A late local success after cloud selection is discarded, and a duplicate
   completion is ignored.
5. Peer safety, none using `testCloudAddresses`:
   - local name resolving to a non-enrolled address;
   - cloud name resolving to a private address, including a `::ffff:127.0.0.1`
     AAAA;
   - IPv4 and IPv6 IP-literal cloud hosts;
   - non-canonical enrolled IPv6;
   - redirect (not followed);
   - wrong certificate.

   Each fails with zero bytes received by the peer. A recording proxy with
   `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set (in a child process) sees zero
   connections.
6. Credential: the local token never reaches a cloud origin and vice versa.
   Aliased (`/var` vs `/private/var` style symlinked directory), hardlinked and
   copied key files on two origins are refused, and `OPENAI_API_KEY` is refused
   for non-OpenAI origins.
7. Mixed generations never reach the media link. A partial-playback failure
   restarts the sentence under a new generation and finishes the reply; a
   barge-in during that restart ends the reply.
8. Bounded calls: logical and attempt counts hold under every fault; the 1.5s
   floor and the 10s verification budget hold.
9. Readiness: one row per transition-table row, plus stale at exactly 6s;
   hysteresis (1 failure does not open, 2 within 30s open, 2 that are 31s apart
   do not, probes < 5s apart are not counted); each missing or wrong
   ready-record field; and each receipt rule (missing receipt, model or
   revision mismatch, accuracy missing or below cloud, too few utterances,
   wrong origin).
10. Configuration: every rule in section 1, plus a check that the test seam is
    unreachable from configuration or environment.
11. The Wave 1 authority chain is replayed with the router in `local-first`
    mode. The cross-process worker test is extended to route STT and TTS
    through the simulator.
12. The contract-suite acceptance in section 6.

Negative controls: revert one at a time; each must fail a fixture.
- the lookup policy;
- the IP-literal check;
- mapped-IPv6 unwrapping;
- the credential identity check;
- `agent: false`;
- the fallback-class table;
- the late-success fence;
- the group route snapshot;
- `refence` (replaced by `interrupt`);
- the stale boundary;
- per-profile quota.

Gates: focused Node suites and the worker suite on every commit that touches
them, then the supported `gate_env` npm-test and web-gate on the final
committed candidate.

## 8. Out of scope / tracked

- Out of scope:
  - Realtime WebSocket (2b);
  - emotion use, "Test voice" and wording changes (3);
  - UI (4);
  - live Mac, OpenAI and device runs (5).
- Already done after Wave 1 (f047e1fa, 8c949a33, worker suite run):
  - quota-class attribution;
  - the repeat prompt under a TTS-only quota;
  - the Stop-during-readback update;
  - the cumulative flow-control counter.
- Remaining tracked items, as separate commits in 2a:
  - recheck the question digest at readback release;
  - a turn fenced only by a lapsed control lease is not re-reasoned later: it
    fails with the repeat request when the lease recovers (or the session
    closes), so an old utterance can never be reasoned or dispatched again.
    Fixture: lapse during reasoning, recover after 10s; no second Responses
    request, no dispatch, the repeat request is shown;
  - the real-worker authority run (item 11).
- Local concurrency: the router does not coordinate `max_concurrent_requests`
  across the two sessions; a 429 busy falls back as specified.
