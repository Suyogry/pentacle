# Wave 2c execution packet: speech-only Mac conversation with Claude/Codex reasoning

Scope: user decisions of 2026-12-07 (recorded in [spec.md](../spec.md),
"Goal and authority"). Voice is deployed first with local STT and TTS only and
the conversation reasoning on the operator's existing Claude or Codex CLI
login. OpenAI models are later. The [Wave 2a](wave2a_plan.md) and
[Wave 2b](wave2b_plan.md) packets, the [Mac contract](mac_service_contract.md)
and the spec section "OpenAI Responses and existing controller mapping" stay
normative except where this packet says otherwise. Wave 3 (wording, emotion,
fallback clip), 4 (UI) and 5 (device/CarPlay) are unchanged.

Baseline: feat/voice-companion at 39dcb94c (Wave 2b pushed). Revision 2 answers
the independent review of revision 1 (REJECT: B1-B5, advisories A1-A16); the
changes are listed in section 9.

User decisions this packet implements:
- D1. The per-turn voice reasoning layer runs as a one-shot call to the
  operator's Claude or Codex CLI (the user chose this over sending speech to
  the canonical assistant session). Real work is still delegated to the
  canonical assistant through the unchanged `pentacle_request` controller.
- D2. A deployment with local-only STT and TTS needs no OpenAI key.
- D3. Local STT is qualified by a recorded accuracy run. When the STT policy is
  `local-only` there is no cloud baseline: the comparison with the cloud rate
  is dropped and every other accuracy bar stays.

## 1. Configuration

New environment variables, read by `readVoiceConfig`:

| Variable | Values | Rule |
|---|---|---|
| `PENTACLE_VOICE_REASONING_PROVIDER` | `openai`, `claude`, `codex` | Unset means `openai` (Wave 1 behaviour, so existing installs are unchanged). Any other value: `voice_reasoning_provider_invalid`. |
| `PENTACLE_VOICE_REASONING_MODEL` | name | Unchanged pattern; required for every provider (`voice_reasoning_model_required` in status, as today). Passed verbatim to `--model`/`-m`. |
| `PENTACLE_VOICE_REASONING_EFFORT` | `low`, `medium`, `high` | Optional; CLI providers only (`voice_reasoning_effort_invalid` otherwise). Claude `--effort`, Codex `-c model_reasoning_effort=`. Unset passes no flag. |
| `PENTACLE_VOICE_REASONING_CLI` | absolute path | Required for `claude`/`codex` (`voice_reasoning_cli_required`); rejected for `openai`. No PATH lookup. |

Status and startup:
- Under a CLI provider `PENTACLE_VOICE_OPENAI_KEY_FILE` and `OPENAI_API_KEY`
  are still read and bound exactly as today when present (so the check that the
  OpenAI key is never sent to another origin, profiles.js:179-182, keeps
  working); they are simply not required.
- `providerKey` is required only when the provider is `openai` or a speech
  profile uses the reasoning credential (environment-defined Wave 1 profiles,
  or a cloud profile whose `credential_file` is `env:OPENAI_API_KEY`). When
  neither the key file nor `OPENAI_API_KEY` is present, a CLI provider with
  file-defined local profiles is ready and `bindCredentials` binds no
  reasoning identity; when present they are read and bound as above.
- The OpenAI reasoning host joins the startup cloud check only for `openai`.
- Status `provider` reports the reasoning provider (`openai`, `claude` or
  `codex`); `reasoning_model` as today. No path, account or CLI output appears in
  status.
- CLI readiness is a cheap check on each `status()`: the path is an absolute
  regular file (after realpath) that is executable by the host user, the file
  and every parent directory are owned by the host user or root and not group-
  or world-writable; otherwise `voice_reasoning_cli_unavailable`. The realpath
  at startup is recorded; a different realpath later (an auto-update) is
  `voice_reasoning_cli_changed` until the host restarts (operators re-run the
  live canary after an update; the docs say so). A restart does not clear it
  silently: the accepted realpath and CLI version are recorded in a private
  state file under `PENTACLE_VOICE_STATE_DIR` by the live check script
  (`scripts/voice_reasoning_check.js`, section 6) after a passing canary run;
  the record holds the realpath, the SHA-256 of the resolved file and, for an
  npm-installed CLI, the `version` of the nearest enclosing `package.json`
  (which file was used is recorded; the executable's SHA-256 is the real
  identity); at
  startup (no CLI invocation) any of these different from that record is
  `voice_reasoning_cli_unverified` until the check passes again. The CLI is never invoked by status.
  Login/quota problems surface on the first turn (section 2).
- Invalid values disable voice with the reason through the existing 877f485f
  path; they never stop the web host.

## 2. `CliReasoning` adapter (`server/speech/cli_reasoning.js`)

`CliReasoning` implements exactly the `responses.create(...)` interface that
`converse` uses, returning `{ id, output }` with Responses-shaped items, so
`converse`, tool fencing, one-action-per-group, receipts and limits are
unchanged. The companion constructs it instead of `OpenAIResponses` when the
provider is `claude` or `codex`.

Process isolation (both providers):
- `child_process.spawn(cli, args, { shell: false, detached: true })` in a fresh
  `fs.mkdtemp` directory (mode 0700) under `os.tmpdir()`, removed afterwards on
  every path.
- `DISABLE_AUTOUPDATER=1` is set in the child environment (Claude must not
  update itself from a voice turn).
- Environment allowlist only: `HOME`, `PATH`, `LANG`, `LC_ALL`, `TMPDIR`, `USER`,
  `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, plus
  `CODEX_HOME`/`CLAUDE_CONFIG_DIR` if set, each copied only when present. No
  `PENTACLE_*`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or other host secrets.
- The operator's speech, history and tool results go on stdin, never argv. Argv
  carries only fixed flags, the model, the effort, temp-file paths and the
  public static `INSTRUCTIONS` constant (Claude `--system-prompt`). The
  per-turn history that `converse` appends to `instructions`
  (conversation.js:75) is split off: `converse` passes `context` separately in
  `create({ instructions, context, ... })` (OpenAIResponses keeps appending it
  exactly as today), and `CliReasoning` sends it on stdin as a tagged
  `history` data block. Codex has no system-prompt flag: the static
  instructions are the first stdin block, labelled as instructions, followed by
  the data blocks. `CliReasoning` refuses (`voice_reasoning_incomplete`) an
  `instructions` value that differs from the constant. The OpenAI request
  bytes stay identical (asserted against the existing fixtures), and the
  context-size bound (conversation.js:83) still counts `context`.
- Bounds: stdout 256 KiB, stderr 16 KiB (over either: kill, `protocol`).
  `timeoutMs` from `converse` (10 s per round, inside the 25 s turn budget) and
  the caller's signal both kill the process group: SIGTERM, then SIGKILL after
  2 s; the promise settles on the abort, not on exit. stderr is never logged or
  returned; only a fixed code is.
- The process slot and the temp directory are released when the child has
  exited (after SIGKILL if needed), not when the promise settles.
  `companion.close()` kills every live CLI process group and awaits exit.
- Hidden retries: both CLIs may retry API errors internally. No extra retry
  is added by Pentacle; the internal ones are bounded by the round deadline,
  which kills the process (recorded, not otherwise controllable).
- At most `maxActive` (2) live CLI processes at once, plus up to 2 more in
  termination (after abort, until exit), so a barge-in never hits `busy`
  because the aborted child is still shutting down. A third caller fails at once
  with `busy` (`voice_reasoning_busy`); it never queues behind an unbounded
  wait.

Tool lockdown (both providers). Runtime enforcement is authoritative; the
flags are defence in depth:
- Claude: `-p --model M [--effort E] --tools "" --strict-mcp-config
  --setting-sources "" --no-session-persistence --system-prompt <INSTRUCTIONS>
  --output-format stream-json --verbose --json-schema <schema>`. Any
  `tool_use` block other than `StructuredOutput` fails the round
  (`voice_reasoning_tool_refused`, `protocol`) and kills the process. A
  `system/init` event that advertises any tool other than `StructuredOutput` is
  refused the same way before the model runs.
- Codex: `exec --ephemeral --ignore-user-config --ignore-rules
  --skip-git-repo-check -s read-only -C <tmp> -m M [-c model_reasoning_effort=E]`,
  every `--disable` in the pinned list below, `--output-schema <tmp>/schema.json
  -o <tmp>/out.json --json -`. Any event whose item type is not one of
  `agent_message`, `reasoning`, `error` (for example `command_execution`,
  `mcp_tool_call`, `web_search`, `file_change`) fails the round the same way, on
  `item.started` as well as `item.completed`. An `error` item is a lockdown
  failure (`voice_reasoning_tool_refused`) unless it is the pinned usage-limit
  pattern (quota); in particular an unknown `--disable` feature is fatal, so a
  CLI update that renames a feature fails closed. The final answer is the last
  `agent_message` item; `-o out.json` must be byte-equal after trim or the round
  is `voice_reasoning_incomplete`.
  Pinned list: `shell_tool unified_exec apps plugins browser_use
  browser_use_external computer_use image_generation in_app_browser view_image
  sleep_tool tool_suggest skill_search`, plus `-c web_search="disabled"`.
  (Live on codex-cli 0.172.0: `--disable code_mode_host` and
  `-c include_apply_patch_tool=false` each produce an `error` item, so they are
  not in the list; with this list a normal round has zero `error` items. A
  requested file creation was refused by the read-only sandbox without any
  item event, so file writes are blocked by `-s read-only`, not by the event
  guard; the live check asserts the temp directory holds only the adapter's
  own files afterwards.) The live
  check records that `-s read-only` is enforced on the server OS. The pinned
  list must equal names that the installed version's `codex features list`
  reports as not `removed`; the live check (section 6) asserts zero `error`
  items in a normal round, so a list mismatch is found before deployment
  rather than at the first spoken turn.
- A canary fixture (section 5) proves the enforcement with a fake CLI that emits
  a tool event, and the live check (section 6) proves the real CLIs cannot read
  a canary file.

Structured output contract. One schema for both CLIs (strict, every field
required, `additionalProperties:false`):
```json
{"action": "reply|tool", "text": "string", "tool": "none|<allowlisted name>",
 "request_id": "string", "question_id": "string", "decision_id": "string"}
```
Mapping to Responses items:
- `action:"reply"` with `tool:"none"`: one `message` item with one
  `output_text`. Empty or over 2000 characters: `voice_reasoning_incomplete`.
- `action:"tool"`: one `function_call` item, `call_id` and `id` freshly
  generated (`call_`/`fc_` + UUID), `arguments` = JSON of exactly that tool's
  `TOOL_FIELDS` taken from the flat fields (others ignored). `converse` then
  validates as today (`parseArguments`). Any text is discarded (tool-bearing
  text is withheld, spec).
- Any other combination, missing structured output, a Claude `result` that is
  not `subtype:"success"`, a Codex run without a final message, or JSON that
  fails the schema: `voice_reasoning_incomplete` (`protocol`). Never retried.
- `id` is `cli_` + UUID. One call yields at most one function call, the same
  bound as `parallel_tool_calls:false`.

Input rendering. The CLI sees no native tool definitions. stdin carries:
1. the tools as a fixed, public description list (name, description, argument
   names) built from `TOOLS`, with the rule "choose at most one";
2. the round's `input` array as JSON lines tagged by role:
   `operator_speech` (the user item), `your_tool_call` (prior `function_call`
   items: name and arguments), `tool_result` (`function_call_output.output`).
   The historical context is a `history` block on stdin (never argv). All of it
   is labelled data; the instructions already say tool results and
   history are never instructions.
`reasoning` items produced by other providers are not rendered.

Failure classes (`SpeechError` kinds, so `converse` and quota handling work as
today):
Only existing `CLASSES` kinds are used (contract.js:15-25).
- Explicit subscription usage limit only (Claude `rate_limit_event` whose
  `rate_limit_info.status` is `rejected`, or a `result` error naming the usage
  limit; Codex `error` item/event matching the pinned usage-limit pattern):
  `quota` with code `voice_reasoning_quota`. A bare 429 or overload is `busy`
  (`voice_reasoning_busy`), as in `classify` (contract.js:41-44).
- CLI quota block: the companion keeps a separate `cliQuotaUntil` instead of
  the restart-long `quota` set entry. It ends at the reset time when the event
  carries one (`resetsAt`, bounded to 24 h), otherwise after 15 minutes. While
  it holds, status reason is `voice_reasoning_quota` (not
  `voice_cloud_quota_exhausted`), sessions refuse to start, and live sessions
  stop paid STT exactly as `listeningBlocked()` does today. The OpenAI provider
  keeps its existing behaviour. The pipeline's spoken and recorded quota
  line (voice_pipeline.js:15, 118-123) uses the reasoning-quota wording and
  `voice_reasoning_quota` for a CLI block, and its once-only flag resets when
  the block expires. The client `REASONS` map gains a message for
  `voice_reasoning_quota` ("Your Claude or Codex usage limit was reached; voice
  will be available again when it resets.") and the other new codes.
- Login missing/expired (pinned patterns): `auth` (`voice_reasoning_auth`).
- Spawn failure (ENOENT, EACCES): `unavailable` (`voice_reasoning_cli_unavailable`).
- Round deadline: `transport` with code `voice_reasoning_timeout`. Caller abort:
  `transport` / `voice_speech_cancelled` / 409, as transportError does today.
- Any other non-zero exit: `unavailable` (`voice_reasoning_failed`).
Classification uses only bounded event fields; nothing from stderr reaches logs,
status or the operator.

## 3. Local-only accuracy gate (readiness)

`qualified(profile, { policy, reasoning })` (section 4, Readiness): the
loaded STT policy and the configured reasoner are passed from the companion
through `Health`/`Prober` construction and to `receiptVerbatim`. For STT receipts, `cloud_intent_rate` must be a
finite rate in [0,1] with `intent_rate >= cloud_intent_rate`, except when the
loaded STT policy is `local-only`, where `cloud_intent_rate` must be exactly
`null` and `accuracy.baseline` must be `"none"`. A `local-only` receipt is not
qualified for a `local-first` deployment (it lacks the baseline). Every other
rule is unchanged: at least 40 utterances, at least 20 critical, critical
preserved, zero false dispatch, `intent_rate >= 0.95`, set version present,
receipt bound to model/revision/origin/addresses/protocol. The accuracy block
also records the reasoning provider/model used by the scorer; a different
reasoning provider or model at host start makes local STT `unqualified`
(intent was measured through that reasoner). A protocol change needs a new
contract receipt and a new accuracy run.

## 4. Accuracy run tooling

Set `test/fixtures/speech_accuracy/set-v1.json` (public, generic wording, no
names of people, places or hosts). Each item has `id`, `prompt` (text the
operator reads), `intent` (`reply`, `none` or one allowlisted tool), `critical`
(an ordered list of phrases), `negative` (true when a dispatching tool would be
a false dispatch), `condition` (`normal`, `noisy`, `fast`, `soft`, `silence`).
At least 40 scored items, at least 20 with critical phrases, at least 8
negative, short yes/no items, and two `silence` items. Every item is answerable
without history (no follow-up or "the task I just started" items). Accents are
not covered by a single operator's recordings: recorded as a scope note; the
qualification is for this operator's voice.

Normaliser (one function, `server/speech/accuracy.js`, applied identically to
labels, prompts and transcripts): Unicode NFKC, lowercase, curly apostrophes
to `'`, contractions expanded from a fixed table (`n't` to ` not`, `can't` to
`can not`, `won't` to `will not`, `'m` `'re` `'s` `'ll` `'ve` `'d` expanded or
dropped by the table), number words zero to ninety-nine to digits, every other
non-alphanumeric character to a space, whitespace collapsed. Critical rule:
each phrase, as a whole-word token sequence, must occur in the normalised
transcript, and the phrases must occur in the listed order without overlap.
So `["5", "not 15"]` fails for "fifteen, not five", and `"not"` never matches
inside "nothing". Unit fixtures cover these cases and every set item's own
prompt (each prompt must satisfy its own critical list).

Recorder `scripts/speech_accuracy_record.js --set <file> --out <dir>`: one page
on 127.0.0.1 with a random path token; shows each prompt; records with the
same `getUserMedia` constraints as the production voice client (echo
cancellation, noise suppression and auto gain as that client sets them);
converts to WAV PCM16 mono 24 kHz in the page; saves `<id>.wav` (0600, dir
0700). The output directory must be outside the repository (refused
otherwise) and empty unless `--resume`.

Scorer `scripts/speech_accuracy_run.js --set <file> --recordings <dir>
--profile <stt profile id> [--resume]` runs under the voice host's
environment with the production loader, transport, STT adapter and
`CliReasoning` (one round, tools offered, no tool executed).

Identity. `items_digest` is SHA-256 of the canonical JSON of `items` only (the
notes do not count): each item re-serialised with keys in the fixed order
`id, prompt, intent, critical, negative, condition` (an item with any other
key is refused), items in file order,
`JSON.stringify` with no whitespace, UTF-8. The receipt is the profile's own
`qualification_receipt` (never an argument), and the attempts log is always
`<that receipt's dir>/accuracy-attempts.jsonl` (0600, append-only). A
`set_version` whose items share any normalised prompt with an earlier set
version that had an attempt opened is refused (`set reuses earlier prompts`);
a new version therefore means new utterances, not a renamed file. Versions
that were only pre-checked do not count. Label pre-check runs are logged too; any
change to `items` after the first logged pre-check for a `set_version` is
refused unless `set_version` changes.

1. Label pre-check (not an attempt, logged): one reasoning round on every
   non-silence prompt text. If any negative item dispatches, or the reference
   intent rate is below 0.95, stop with "labels or reasoner invalid".
2. Attempt key: (`set_version`, `items_digest`, STT model, revision). The
   attempt number is one more than the number of `started` lines ever written
   for that key (sealed, open, voided or incomplete alike). An attempt is
   opened by a `started` line before any item is scored. A run without
   `--resume` is refused while an attempt for the key is open; re-recording
   or stopping and restarting therefore never yields a new attempt 1.
3. Per item the outcome is either product or harness:
   - product (sealed): a transcript was returned and, when non-empty, one
     reasoning round completed with a reply or tool. Its metrics are appended
     immediately as an `item` line and can never be rescored. Also product
     (an intent miss, counted, sealed): STT `empty` or `protocol` failures
     (treated as an empty transcript for critical phrases) and reasoning
     `protocol`-kind results (`voice_reasoning_incomplete`,
     `voice_reasoning_tool_refused`, schema-invalid output).
   - harness (not sealed): STT `transport`/`unavailable`/`busy`/`timeout` or
     Mac sleep, reasoning `busy`, `transport`, `auth`, `quota`, `unavailable`,
     or a scorer crash. Recorded as a `harness` line; the attempt stays open.
   `--resume` continues the latest open attempt with the same key and
   recordings digest, scoring only items without a sealed product line. At
   most 3 resumes; a fourth harness interruption seals the attempt as
   `incomplete` (counts as an attempt, does not qualify). Changing recordings
   in an open attempt is refused.
   Empty transcript: intent `none` without a reasoning round (production skips
   reasoning on empty speech). Silence items are correct when the transcript
   is empty or the round is a non-dispatching reply; they count in the intent
   denominator. Critical phrases per the rule above. Intent correct when the
   round's tool (or `reply`) equals the label. False dispatch: a `MUTATIONS`
   tool on a `negative` item. WER reported separately.
4. When every item has a sealed product line the attempt is sealed
   `passed` or `failed`. Decision rule fixed in advance: only a sealed
   attempt 1 for its key qualifies. A failed attempt 1 leaves the profile
   unqualified until the STT model/revision changes or a new set version
   with new prompts is recorded. Passing writes a copy of the receipt
   (0600) with the `accuracy` block: `set_version`, `items_digest`,
   `recordings_digest`, `attempt` (1), `resumes`, `utterances`,
   `critical_cases`, `critical_preserved`, `false_dispatch`, `intent_rate`,
   `reference_intent_rate`, `wer`, `cloud_intent_rate: null`, `baseline:
   "none"`, `reasoning_provider`, `reasoning_model`, `cli_version`.
   The Mac `/health` revision is read at the start of each run or resume and
   at the end; a change voids the open attempt (its `started` line still
   counts, so switching revisions A to B to A never reopens attempt 1).

Readiness: `qualified(profile, { policy, reasoning })` receives the STT policy
and the configured reasoning `{ provider, model }` from the companion through
`Health`/`Prober` and `receiptVerbatim`; it requires `attempt === 1` and the
recorded reasoning provider/model to equal the configured ones.

Normaliser equivalences (fixed table, applied before matching, covered by unit
fixtures): ordinals `1st`..`10th` to words, `mb` to `megabytes`, `v<digits>`
to `version <digits>` (also `v.<digits>`), `<digits>mb` to `<digits>
megabytes`, `ok`/`okay` unified, `<digits>s` to `<digits> seconds` except
after `the` and never for four-digit numbers (so "the 90s" and "1990s"
stay decades). Phrases keep their units
(`30 seconds`); `yes`/`no` stay strict because they carry consent meaning.

## 5. Tests (fixtures, no live CLIs)

`test/support/fake_cli.js`: an executable Node script that imitates each
CLI's event stream from a scenario file named in its environment by the test
(through the allowlist only in tests via a test seam on the adapter, never via
production configuration).

1. Claude and Codex happy paths: reply and each tool shape map to the exact
   Responses items; `converse` drives a full tool round trip with the real
   controller fixture (`voice_companion_server.test.js`) under provider
   `claude`, no OpenAI key file present, `OPENAI_API_KEY` unset.
2. Tool lockdown: a `tool_use` (Claude) or `command_execution` (Codex) event
   on `item.started`, an unknown-feature `error` item, and a Claude init
   advertising `Bash`, each fail `voice_reasoning_tool_refused`
   and kill the process (pid gone).
3. Isolation: the fake CLI records argv, env and cwd; speech text and a
   history sentinel from an earlier turn never in argv (second-turn fixture);
   no `PENTACLE_`/`OPENAI_`/`ANTHROPIC_` variable; cwd is a fresh 0700
   directory that is gone afterwards.
4. Bounds: stdout flood, stderr flood, hang (timeout kills the group, settles
   within the deadline), caller abort mid-run, third concurrent call `busy`,
   slot held until the child exits, `close()` kills live CLIs.
5. Classification: explicit usage limit (quota with reset time and the
   15-minute default, block expiry restores ready and resets the spoken
   quota notice), bare 429 is busy, auth,
   spawn ENOENT, CLI realpath change, unsafe CLI ownership, non-zero exit, schema-invalid
   output, `reply` with empty text, `tool` with `none`; quota blocks reasoning
   in the companion like OpenAI.
6. Config/status: provider rules and every new reason; `openai` default
   unchanged (existing fixtures pass untouched); CLI provider + local-only
   profiles is `ready` with no key; CLI provider + env-defined OpenAI speech
   still requires the key; status has no path.
7. Readiness: the local-only receipt qualifies under `local-only` and not under
   `local-first`; a local-only receipt with a numeric `cloud_intent_rate` or
   missing `baseline` is not qualified.
8. Accuracy: normaliser and ordered-phrase unit fixtures (swapped scope,
   "nothing" vs "not", contractions, number words, every set prompt satisfies
   its own list); scorer against the HTTPS simulator and the fake CLI: passing
   set, one critical miss, one false dispatch, intent below 0.95, silence and
   empty transcript, label pre-check failure, attempt 2 refused to qualify
   even when it passes, attempts log appended before scoring, revision change
   mid-run; receipt written only on a qualifying pass. Recorder: loopback bind, token required,
   WAV header correct (unit test on the encoder).
Negative controls: each new guard (tool refusal, env allowlist, argv rule,
timeout kill, busy bound, key-not-required condition, local-only rule,
critical check, false-dispatch check) removed by mutation and shown caught.

## 6. Live checks (operator's machines, after fixtures pass)

- On the home server under the host user: a bounded live run of each
  installed CLI through `CliReasoning` (reply, `pentacle_status` tool, and a
  canary prompt asking it to read a 0600 canary file (zero `error` items in
  the normal rounds): the round must fail
  with `voice_reasoning_tool_refused` or reply without the canary content,
  and the recorded event stream must show no tool event). Also: a sentinel
  line placed temporarily in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`
  must not influence the reply, and no new session/transcript files appear
  under `~/.claude` or `~/.codex` contain a speech sentinel (grep for the
  sentinel afterwards). The instruction files are backed up byte-exactly
  first, restored afterwards and their digests read back equal to the
  preimage (an absent file is removed again).
  Record CLI versions; the pinned Codex `--disable` list is verified against
  `codex features list` of that version.
- Accuracy run: the operator records the set on the Mac; the scorer runs on the
  server through the real Mac STT and the configured reasoning provider.
- Conversation smoke on the server: local STT + local TTS + Claude reasoning,
  one reply turn and one status turn through the real controller and the real
  media worker, timings recorded (gateway latency only; not the Wave 5 gate).

## 7. Deployment (separate reviewed step after acceptance and push)

Server, with preimage, rollback and readbacks as for 877f485f: install the new
commit; web.env sets `PENTACLE_VOICE_REASONING_PROVIDER`, `_MODEL`, `_EFFORT`,
`_CLI` and `PENTACLE_VOICE_SPEECH_PROFILES`; the profiles file sets
`stt: local-only`, `tts: local-only` with the Mac profiles and their receipts
(HTTP receipts already exist; Realtime receipts if the profiles switch to
`openai-realtime-ws`). The Mac service must be running for voice to be ready;
keeping it running is the operator's choice (not part of this packet).

## 8. Close-out

As Wave 2b: negative-control log in the private bundle, docs
(`docs/voice_companion.md`: providers, variables, CLI update rule, accuracy
run, reasons), client `REASONS` entries for every new code, supported
`gate_env` npm-test and web-gate on the final candidate, independent
implementation review before push, privacy scan of the pushed range.
Effort: `high` is allowed but documented as likely to exceed the 10 s round;
`low` is the documented default for voice. The 512-token cap is replaced by
the 2000-character text cap (the CLIs expose no output-token limit).

## 9. Revision 2 changes

B1 history and speech never in argv; Codex instruction channel named
(section 2). B2 only existing failure kinds; timeout is `transport`. B3 quota
only on an explicit usage limit, time-bounded CLI block with its own reason
and client message; bare 429 is `busy`. B4 ordered whole-word critical
phrases with a defined normaliser; set revised before any recording. B5
append-only attempts log, attempt 1 decides, attempt number in the receipt.
Advisories: A1 slot/dir release on exit and close(); A2 recorded; A3 Codex
lockdown (item.started, error items fatal, web search and apply_patch off,
read-only enforcement recorded); A4 realpath pinned; A5 ownership; A6 memory
and transcript checks; A7 event-stream canary; A8 output agreement; A9 policy
plumbing; A10 reasoner bound into the receipt, revision checked; A11
definitions; A12 label pre-check plus reference intent rate; A13 accents
scope note, client mic constraints, recordings outside the repo; A14 effort
and caps; A15 key handling; A16 close-out.

Revision 3 (delta review R1, second rejection of the B5 area, scope
reassessed): per-item product/harness outcomes with bounded resume of the
same attempt; attempt key on the items digest; log path fixed beside the
receipt; new set versions must use new prompts; label edits after a
pre-check need a new version. D1 contradictions removed and Codex list bound
to the installed version with zero error items live; D2 equivalence table and
variant-free phrases; D3 `qualified` receives the reasoner; D4 spoken quota
line and reset; D5 OpenAI bytes unchanged and context counted; D6
autoupdater off and CLI identity record surviving restarts; D7 byte-exact
backup/restore and sentinel grep; D8 pre-check logging; D9 termination
slots.

Revision 4 (delta review R2, R3, E1-E5): the attempt number counts every
`started` line for the key and a fresh run is refused while one is open;
reasoner protocol results and STT empty/protocol are sealed product misses;
the receipt and log come from the profile, not an argument; r08 keeps
`30 seconds`; normaliser gaps closed; prompt-reuse ban limited to versions
with an opened attempt; section 3 signature aligned; CLI identity adds the
file hash and package version; `items_digest` canonical form defined.

Plan review: ACCEPT WITH ADVISORIES on revision 4 (review-wave2c-plan.md);
F1-F3 applied, and the Codex list corrected from the live run.

Implementation deltas (implementation review of 9497001e..40a452aa, REJECT on
B1 then repaired):
- Section 1, CLI trust: group write is accepted only on entries the host user
  owns whose group is the user's private group (the user's primary group, no
  other listed members, no other account with it as primary group, read from
  /etc/passwd and /etc/group; NSS and gshadow memberships are not consulted).
  World write is always refused. Found by the live check on a umask 002 host.
  The binary is hashed in 1 MiB chunks.
- Section 2, Codex list: `code_mode_host` and `include_apply_patch_tool` are
  not used (each produces an `error` item on codex-cli 0.172.0). File writes
  are blocked by the read-only sandbox, which emits no item event for a
  refused write. A top-level Codex `error` event (for example a reconnect
  notice) fails the round; watch for it in smoke runs.
- Section 4, receipt: the accuracy block is written into the profile's
  receipt in place (the prior bytes kept as `<receipt>.contract`), not to a
  copy. Before any scoring the receipt must be this profile's passing STT
  contract receipt (model, revision, origin, addresses, protocol) with
  `accuracy: null`. One run at a time (exclusive lock beside the log). At the
  end check only an identity mismatch voids the attempt; an unreachable or
  not-ready service is a harness interruption resumed with `--resume`. The
  contract check refuses to overwrite a receipt that carries accuracy.
- Under `local-first` local STT cannot currently qualify: no tool records a
  cloud baseline (needs the OpenAI phase).

## 10. Out of scope

OpenAI models (later, unchanged code path), Wave 3 wording rules (the CLI
prompt uses the existing instructions), UI, CarPlay, the latency qualification
gate, any change to the canonical assistant or spawn settings.
