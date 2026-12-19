"""Stop on the always-on assistant's composite thread interrupts its bound seat.

The composite has no pane; `send.interrupt` resolves it through the
composite's current binding and then runs the ordinary interrupt path with the
binding's generation, so every existing seat check still applies.
"""

from __future__ import annotations

import asyncio
from copy import deepcopy
from types import SimpleNamespace

import pytest

from sessions import VerbError
from store import Store
from uiverbs import UIVerbs
from test_assistant_standing_authority import setup_case

LOCAL = "local"
PEER = "peer"
COMPOSITE = "assistant"
SEAT = "v2-seat"
SEAT_GEN = "seat-generation"
PANE = {"pane_pid": "4242", "pane_id": "%7", "session_name": SEAT}


class Composite:
    enabled = True

    def __init__(self, binding):
        self._binding = binding
        self.reads = 0

    def is_stream(self, stream_id):
        return str(stream_id) == f"{LOCAL}:{COMPOSITE}"

    async def binding(self):
        self.reads += 1
        if isinstance(self._binding, Exception):
            raise self._binding
        return {"type": "assistant.binding.ok", "composite_stream_id": f"{LOCAL}:{COMPOSITE}", **self._binding}


class Store_:
    def __init__(self):
        self.rows = {(LOCAL, SEAT): {"status": "open", "session_generation": SEAT_GEN, "pane_pid": PANE["pane_pid"]},
                     (PEER, SEAT): {"status": "open", "session_generation": SEAT_GEN, "pane_pid": PANE["pane_pid"]},
                     (LOCAL, COMPOSITE): {"status": "open", "session_generation": "composite-generation"}}

    async def fetch_session(self, host, name):
        row = self.rows.get((host, name))
        return deepcopy(row) if row else None


class Tmux:
    def __init__(self):
        self.keys = []
        self.alive = {SEAT}

    async def has_session(self, name):
        return name in self.alive

    async def session_state(self, name):
        return "alive" if name in self.alive else "gone"

    async def pane_identity(self, name):
        return deepcopy(PANE)

    async def run(self, *args):
        self.keys.append(args)
        return 0, ""


class Hosts:
    local_host = LOCAL

    def __init__(self, tmux):
        self.peers = {PEER: object()}
        self.tmux = tmux

    async def ensure_reachable(self, host, what):
        return None

    def tmux_for(self, host):
        return self.tmux


class Sessions:
    local_host = LOCAL

    def assert_local(self, host, what):
        if host != LOCAL:
            raise VerbError("unsupported_host", f"{host} is not local for {what}")


class QueuedSendNow:
    def __init__(self):
        self.cancelled = []

    async def cancel_locked(self, sid, generation):
        self.cancelled.append((sid, generation))

    async def send(self, msg):
        raise AssertionError("queued send now must not run for a composite")


def rig(binding=None, seat_host=LOCAL):
    store, tmux = Store_(), Tmux()
    composite = Composite(binding if binding is not None else {"stream_id": f"{seat_host}:{SEAT}", "generation": SEAT_GEN})
    ui = UIVerbs(store, Sessions(), SimpleNamespace(tmux=tmux, hosts=Hosts(tmux)))
    ui.queued_send_now = QueuedSendNow()
    ui.assistant_composites = lambda: {"assistant": composite}
    return ui, store, tmux, composite


def stop(ui, **extra):
    msg = {"request_id": "irq", "host": LOCAL, "session_name": COMPOSITE,
           "expected_session_generation": "composite-generation", **extra}
    return asyncio.run(ui.send_interrupt(msg))


def test_d1_composite_stop_interrupts_the_bound_seat_once():
    ui, _store, tmux, composite = rig()
    result = stop(ui)
    assert result["type"] == "send.interrupt.ok", result
    assert result["interrupted"] is True and result["confirm"] == "interrupt_unconfirmed"
    assert (result["host"], result["session_name"]) == (LOCAL, COMPOSITE)
    assert result["seat_stream_id"] == f"{LOCAL}:{SEAT}"
    assert tmux.keys == [("send-keys", "-t", f"={SEAT}:", "Escape")]
    assert composite.reads == 1
    assert ui.queued_send_now.cancelled == [(f"{LOCAL}:{SEAT}", SEAT_GEN)]


@pytest.mark.parametrize("binding,code", [
    ({"stream_id": "", "generation": ""}, "assistant_seat_unbound"),
    ({"stream_id": f"{LOCAL}:{SEAT}", "generation": ""}, "assistant_seat_unbound"),
    (ValueError("assistant_binding_corrupt"), "assistant_binding_unavailable"),
    ({"stream_id": f"{LOCAL}:{COMPOSITE}", "generation": SEAT_GEN}, "assistant_seat_invalid"),
    ({"stream_id": "no-separator", "generation": SEAT_GEN}, "assistant_seat_invalid"),
], ids=["unbound", "no-generation", "read-fails", "seat-is-composite", "malformed"])
def test_d2_refusals_send_no_key(binding, code):
    ui, _store, tmux, _composite = rig(binding)
    result = stop(ui)
    assert result["type"] == "send.interrupt.error" and result["error_code"] == code, result
    assert tmux.keys == []


def test_d2_queued_send_now_is_refused_on_a_composite():
    ui, _store, tmux, composite = rig()
    with pytest.raises(VerbError) as exc:
        stop(ui, queued_send_now={"optimistic_id": "x"})
    assert exc.value.code == "queued_send_now_unsupported"
    assert tmux.keys == [] and composite.reads == 0


def test_d3_a_seat_replaced_after_the_binding_read_is_stale():
    ui, store, tmux, _composite = rig()
    store.rows[(LOCAL, SEAT)]["session_generation"] = "replacement"
    with pytest.raises(VerbError) as exc:
        stop(ui)
    assert exc.value.code == "stale_session_generation"
    assert tmux.keys == []


def test_d4_a_seat_on_a_peer_uses_the_remote_path_with_the_binding_generation():
    ui, store, tmux, _composite = rig(seat_host=PEER)
    result = stop(ui)
    assert result["type"] == "send.interrupt.ok", result
    assert tmux.keys == [("send-keys", "-t", PANE["pane_id"], "Escape")]
    store.rows[(PEER, SEAT)]["session_generation"] = "replacement"
    tmux.keys.clear()
    result = stop(ui)
    assert result["error_code"] == "stale_session_generation" and tmux.keys == []


def test_d5_an_ordinary_interrupt_is_unchanged_and_reads_no_binding():
    ui, _store, tmux, composite = rig()
    result = asyncio.run(ui.send_interrupt({"request_id": "irq", "host": LOCAL, "session_name": SEAT,
                                            "expected_session_generation": SEAT_GEN}))
    assert result["type"] == "send.interrupt.ok" and "seat_stream_id" not in result
    assert tmux.keys == [("send-keys", "-t", f"={SEAT}:", "Escape")]
    assert composite.reads == 0


def test_d5_no_composites_wired_keeps_todays_behaviour():
    ui, _store, tmux, _composite = rig()
    del ui.assistant_composites
    result = stop(ui)
    assert result["type"] == "send.interrupt.ok" and result["confirm"] == "pane_unavailable"
    assert tmux.keys == []


def test_d6_interrupt_v1_only_with_a_direct_primary():
    from assistant_composite import AssistantComposite, AssistantCompositeConfig
    from test_assistant_standing_authority import COMPOSITE_STREAM
    async def go():
        store = Store(":memory:"); store.start()
        try:
            router_mode, _, _, _ = await setup_case(store)
            assert "interrupt_v1" not in router_mode.project_session({})["capabilities"]
            direct = AssistantComposite(store, config=AssistantCompositeConfig(
                enabled=True, stream_id=COMPOSITE_STREAM, name="direct-case",
                direct_primary_stream_id="local:v2-direct", direct_primary_generation="g-direct"))
            assert direct.project_session({})["capabilities"]["interrupt_v1"] is True
        finally:
            store.stop()
    asyncio.run(go())


def test_d7_resolution_precedes_the_maintenance_guard():
    from contextlib import asynccontextmanager
    ui, _store, tmux, _composite = rig()
    seen = []
    @asynccontextmanager
    async def guard(host, name):
        seen.append((host, name))
        yield
    ui._maintenance_guard = guard
    assert stop(ui)["type"] == "send.interrupt.ok"
    assert seen and all(pair == (LOCAL, SEAT) for pair in seen), seen
    assert len(tmux.keys) == 1
