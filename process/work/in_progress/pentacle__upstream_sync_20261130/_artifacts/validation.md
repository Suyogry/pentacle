# November 30 integration evidence

Fork preimage: `0578f30661f16a9727f44d3617ffe6f503ddc20e`.
Official input: `281efe7d473ccc892cb0ca828e09e495adb2ca06`.
Independent spec QA accepted `478a5cf1` after requiring supported contract,
browser and hosted validation explicitly.

Merge `d3ad36ff` combines both histories. Eighteen conflicts were resolved by
combining fork credential behavior with upstream assembly, protocol metadata,
web model authorization, delivery handoff tracking and test changes. The scoped
stream and mobile-summary grouping keys are both retained. The dependency lock
retains Electron and packaging versions and adds the upstream runtime packages.

## Repairs and negative controls

- Desktop build resource URLs remain file-relative after the web builder starts
  producing root-relative URLs. The test resolves actual file URLs and verifies
  every script/stylesheet remains inside the desktop build directory.
- Independent boundary QA rejected the omitted native lane authorization hook.
  A real-main IPC regression reproduced `Lane show unauthorized` before the
  repair. `fc1901b4` wires `desktopPolicy.trusted(sender)` and proves legitimate
  reads plus rejection of foreign, subframe and destroyed senders.
- Root Node execution initially passed 263 of 264 files; parity identified two
  absent native methods. `f50f6fc7` adds only the named lane/read-receipt methods.
  The renewed full gate passes all 264 files with no cleanup or runner errors.
- New upstream contract clients assumed anonymous loopback admission. The first
  hosted contract run failed 16 cases at authentication. `da6da4fe` provisions a
  private disposable operator registry/token and authenticates each connection
  with its own nonce. All 20 contract cases then pass locally and on hosted Linux.
- Browser controls now authenticate their own seat hello; anonymous native
  clients must be denied. The two reproduced browser scenarios pass after repair.
  The obsolete full browser run was deliberately cancelled, with its receipt
  retained, rather than allowing repeated known fixture timeouts.
- Hosted unit collection exposed a new HostTmux fake without private token
  staging. `87e2d5bb` adds in-memory staging; its 84 interrupted-spawn/settle tests
  pass without relaxing the production credential requirement.
- Official `ajv` 8.17.1 introduces GHSA-2g4f-4pwh-qvx6. Pin the first patched
  compatible version 8.18.0. Model library/API tests pass (33); production audit
  returns zero. The six pre-existing moderate packaging findings remain.

## Completed local checks and input bounds

- Supported Python 3.13 / Node 22 gate preparation succeeds for CLI/shared/Node
  and browser targets. macOS `v2-merge` preparation is explicitly unavailable:
  the required 127.0.0.2 alias is absent. No host network or launchd change made.
- Independent prerequisite review accepts the split hosted Linux
  contract/full-unit-shards/smoke equivalent, plus structure and coverage checks.
  No preflight flag is forged or bypassed.
- Full CLI: 9,542 passed, 13 skipped for unconfigured optional memory repository.
  Shared: 417 passed. Inputs are merged `d3ad36ff`; later changes do not alter
  their relevant production sources. Independent credential sets: 2,541 CLI,
  149 daemon and 45 Node tests passed. Repaired native/preload set: 42 passed.
- Conflict-related daemon/launch tests: 97 passed. Mic HTTP security: 46 passed
  with the existing Python 3.14 environment (the prepared service-only 3.13
  environment lacks numpy; that initial collection failure is retained).
- Chat core: 446 passed plus TypeScript test contracts. Dashboard library:
  build, checked dist and all 60 tests pass.
- Real Electron smoke on the merged/fixed native adapter passes isolation,
  authenticated spawn/terminal/send/output and disconnected refusal; owned
  daemon/Electron/tmux processes and generated credentials are cleaned up.
- Structure contract passes six layers; local structure owner remains pending
  configuration, as reported by the official checker.

## Hosted identity and remaining gates

Validation-only draft PR: `https://github.com/Suyogry/pentacle/pull/3`, with
auto-merge disabled. Latest code candidate: `87e2d5bb9b8db1ae9b47010fab689670d2e61155`.
Its hosted run is `46463858863`; previous runs are retained as failures or
superseded cancellations, never counted as passes. Actual merge checkout/tree,
selected suite receipts, full browser and final Node results, independent final
QA, promotion and continuity readbacks remain pending.

Raw local/hosted logs, process proofs and synthetic credential artifacts remain
outside public source. Final evidence will bind their digests without exposing
private host configuration. Live main and its authenticated daemon remain at
the recorded preimage throughout validation.
