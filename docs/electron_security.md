# Desktop isolation

The retained Electron desktop uses a sandboxed renderer with Node integration
disabled and context isolation enabled. Main, asset and chat popout windows load
browser bundles from `renderer/dist/desktop/`. Run `npm start` to build these
assets before launch; `npm run build:desktop` builds them without launching.
All desktop packaging commands build the same assets first. Direct `electron .`
requires a prior desktop build.

The main process loads private configuration and authenticates to the daemon.
A sandbox-compatible preload exposes the existing named `window.cc` methods,
public `window.HOST` metadata and a credential-redacted startup configuration.
The UI gets a mutable copy of that configuration for its existing settings.
Backend tokens, credential paths and secret-named optional adapter fields stay
in the host. Keep secrets in credential files rather than embedding them in
presentation strings, startup messages or executable command strings.

Every desktop IPC handler, including terminal and clipboard handlers, requires
a live window registered by the main process, its main frame, and its exact
expected file document. A matching URL in another window grants no authority.
Navigation, new windows and webviews are refused. A desktop content security
policy blocks inline/evaluated/remote scripts, network connections, embedded
frames, objects and form submissions. Existing inline styles, local images,
fonts and blob media remain usable. External HTTP(S) links use the named
main-process browser-opening method.

These changes preserve the daemon's existing permissions and agent autonomy.
They add no task approval prompts. The named bridge remains privileged: its
terminal and agent operations intentionally retain their existing authority.
Treat renderer injection as a security defect even with isolation enabled.

Built-in dashboards remain available. Private hosted dashboards and arbitrary
third-party adapters are not supported by the file-based desktop; use the
[authenticated web host](../server/README.md) for hosted views. This change does
not enable the public desktop's currently unimplemented chat-popout IPC action
or other external adapters. The retained chat-popout manager uses the same
window policy when invoked by an integration.

For a graphical macOS check, install tmux and lsof, install Python dependencies
as documented in the [daemon README](../services/chat-stream-v2/README.md), run
`npm run build:desktop`, then `python tools/public_desktop_smoke.py`. The smoke
uses temporary credentials, a private tmux socket and a synthetic provider. It
checks real desktop startup, settings, authenticated spawn/send and terminal
output, rendered replies, asset popout/reload/dock, chat-manager context,
reconnect, reload and disconnected rejection. It also probes CSP, Node-global
absence, unowned/wrong-document/child-frame IPC and navigation. Evidence and a
screenshot remain in the printed temporary directory; temporary credentials
and the owned daemon/tmux processes are removed. Clipboard method parity is
unit-tested without reading your clipboard; no physical mic or paid provider is
used. This is source validation on macOS, not Windows/Linux or hardware
certification. The separate terminal interaction fixture retains Node access
for source inspection and does not establish production-window isolation.

## Runtime and tooling updates

The desktop currently locks Electron 44.11.6 and declares a minimum of 44.9.3
within the 44.x series. These versions include the upstream mitigation for compromised
intermediate certificates ([official advisory](https://github.com/electron/electron/security/advisories/GHSA-jr5w-w6x2-84p9)).
Electron is declared as a development dependency but is the desktop runtime;
`npm audit --omit=dev` alone does not cover it.

Install the exact checked-in dependency set with `npm ci`, then rebuild with
`npm run build:desktop` or `npm run build:mac`. Electron's package downloads its
matching executable on first use if needed. An existing packaged app keeps its
old runtime until rebuilt/replaced; changing the lockfile does not patch a
separate installed application. No task permission or approval setting changes.

The dependency refresh also updates brace-expansion, undici, fast-uri and
http-cache-semantics within their existing compatible ranges. The cache advisory
is [disputed by its maintainer](https://github.com/kornelski/http-cache-semantics/issues/56):
`Set-Cookie` alone does not make a response private. Version 4.3.0 leaves the
reported audit range; this is not proof that its cache semantics changed.
Pentacle's affected consumer is download tooling, not a shared application cache.
Do not suppress findings or use forced major upgrades to obtain a clean audit.

For dependency validation, run both `npm audit` and `npm audit --omit=dev`, both
renderer builds, shared chat-core checks and the desktop smoke above. Run the
root tests using a supported Python interpreter for their daemon probes, e.g.
`PENTACLE_PYTHON="$(pwd)/.venv/bin/python" npm test -- --file-timeout-ms 120000`.
The full/production audits reported zero advisories at this refresh; that is a
time-bound dependency result, not a complete application or Python security audit.
