# Stop on the always-on assistant's thread

Status: in progress. Owner: the lead agent of this session. Repos: this repo (daemon)
and the mobile fork (app).

## Problem

The operator opens the assistant's thread in the mobile app. This thread is the
composite stream, for example `local:assistant`. The app shows a Stop button while
the assistant works, but Stop does nothing:
- The app refuses to send an interrupt for a session whose `session_kind` is
  `assistant_composite` (pentacleStream.ts `interruptSend`).
- The daemon's `send.interrupt` only knows real panes. The composite has no pane
  (its capabilities say `pane: false`), so the work it shows is done by the bound
  primary seat.

## Contract

S1. **Daemon resolves the composite.**
- When `send.interrupt` names a host and session whose stream id belongs to an
  enabled assistant composite, the daemon reads that composite's current binding
  (`composite.binding()`).
- It then interrupts the bound seat, using the binding's `stream_id` and
  `generation` as the target host, session name and `expected_session_generation`.
- The caller's own `expected_session_generation` (the composite's) is not compared
  with the seat. Everything after resolution is today's interrupt path, so its
  checks hold:
  - the capacity-retry hold;
  - the stale-generation refusal when the seat was replaced since the binding was
    read;
  - the local pane check;
  - the remote pane identity checks;
  - the maintenance guard.
- The reply keeps the caller's composite `host` and `session_name`, and adds
  `seat_stream_id`.

S2. **Refusals.** All are `send.interrupt.error`, and no key is sent:
- No seat bound (empty stream id or generation): `assistant_seat_unbound`.
- The binding read fails: `assistant_binding_unavailable`.
- `queued_send_now` on a composite: `queued_send_now_unsupported`. A composite has
  no provider queue rows of its own.
- A bound stream id that itself names a composite, or that is not of the form
  `host:name`: `assistant_seat_invalid`.

S3. **Capability.**
- The composite's projected session adds the capability `interrupt_v1: true`.
- Daemons without this change keep `pane: false` and no `interrupt_v1`. On those, a
  composite interrupt returns `pane_unavailable` without sending a key.

S4. **App.**
- `interruptSend` allows a composite only when `capabilities.interrupt_v1 === true`.
- Queued "Send now" stays refused on composites, as do all other composite
  restrictions.
- The request carries the composite's own host, session name and generation.
- Results and errors go through today's handling. The stale-generation and
  pane-unavailable rearm behaviour is unchanged.

S5. **Docs.** Document composite Stop in the chat protocol docs (`send.interrupt`)
and the assistant docs.

S6. **Spec review advisories (adopted).**
1. Resolution runs first in `send_interrupt`. The ingress maintenance guard, the
   queued-send-now branch and the capacity-retry hold all see the seat (or refuse
   the composite) and never the composite's own name.
2. `interrupt_v1` is projected only when the composite has a direct primary
   configured (`env_config.direct_primary`). In router mode the binding is empty and
   Stop would always fail, so it is not offered.
3. Stop does not settle the thread. The thread's working state comes from the
   composite's pending requests. An Escape to the seat stops its current turn but
   does not settle a pending request, so the thread can keep showing "Waiting for
   ..." (and Stop) until the seat replies or the request settles. The docs say
   so. The acceptance receipt records what the operator sees after Stop.
4. Scope: only the bound primary seat is interrupted. Work lanes and child agents it
   started keep running. The docs say so.
5. UIVerbs takes the server's own composite lookup (`server._composites`), wired in
   main.py next to `capacity_retry`. It is not a second list.

## Tests
- D1: a composite interrupt reads the binding and sends one Escape to the bound
  seat's pane. The reply carries the composite identity and `seat_stream_id`. A
  caller generation equal to the composite's (not the seat's) does not refuse.
- D2: an unbound seat, a binding read failure, an invalid or composite seat id, and
  queued_send_now on a composite are each refused with no key.
- D3: a seat replaced after the binding read (row generation differs) is refused as
  `stale_session_generation` with no key.
- D4: a seat on a configured peer uses the remote path with the binding generation.
- D5: a non-composite interrupt is unchanged.
- D6: the projected composite session carries `interrupt_v1` only with a direct
  primary configured.
- D7: resolution precedes the ingress maintenance guard (the guard sees the seat).
- A1 (app): `interruptSend` on a composite with `interrupt_v1` sends `send.interrupt`
  with the composite identity. Without it, it rejects as today. `canSendQueuedNow`
  stays false for composites.

## Deployment (private)
Restart pentacle-daemon (the operator has stopped all agents), restore the assistant
seat, then rebuild and install the app. Acceptance: Stop on the assistant's thread
while it works sends Escape to the seat.
