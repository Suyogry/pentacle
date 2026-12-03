import asyncio
import base64
import json
from pathlib import Path
from queue import Queue
import tempfile
import shutil
import time
from types import SimpleNamespace
import unittest
import uuid

from aiohttp import ClientSession, web
from aiortc import AudioStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from engine import BoundedStreamer, ResidentEngine, SpeechFailure, choose_device
from worker import Call, Service, credential


class FakeEngine:
    def __init__(self):
        self.ready, self.active = True, None
        self.info = {"model": "microsoft/VibeVoice-Realtime-0.5B", "device": "fixture"}
        self.started = []
        self.cancelled = False

    async def stream(self, identity, text):
        if self.active:
            raise SpeechFailure("speech_busy")
        self.active, self.cancelled = identity, False
        self.started.append(text)
        try:
            # Distinct nonzero PCM in deliberately unaligned chunks.
            for _ in range(6):
                if self.cancelled:
                    return
                yield b"\x00\x10" * 1600
                await asyncio.sleep(.005)
        finally:
            self.active = None

    def cancel(self):
        self.cancelled = True

    async def close(self):
        self.ready = False


def stuck_child(commands, output):
    identity, _ = commands.get()
    output.put(("audio", identity, b"\0\0" * 100))
    time.sleep(30)


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = FakeEngine()
        self.service = Service(self.engine, "a" * 48, "pending")
        self.runner = web.AppRunner(self.service.app())
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await self.site.start()
        self.port = self.site._server.sockets[0].getsockname()[1]
        self.service.host = f"127.0.0.1:{self.port}"
        self.base = "http://" + self.service.host
        self.http = ClientSession(headers={"Authorization": "Bearer " + "a" * 48})
        self.peers = []

    async def asyncTearDown(self):
        await asyncio.gather(*(p.close() for p in self.peers))
        await self.http.close()
        await self.runner.cleanup()
        self.assertEqual(len(self.service.calls), 0)

    async def reserve(self):
        identity = str(uuid.uuid4())
        async with self.http.post(self.base + "/v1/calls", json={"call_id": identity}) as response:
            self.assertEqual(response.status, 201)
        return identity

    async def test_http_and_ws_require_auth_host_and_absent_origin(self):
        for headers in ({"Authorization": "wrong"}, {"Host": "evil.test"}, {"Origin": "http://evil.test"}, {"Origin": "null"}):
            async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4())}, headers=headers) as response:
                self.assertIn(response.status, (401, 403))
        self.assertEqual(len(self.service.calls), 0)
        identity = await self.reserve()
        from aiohttp import WSServerHandshakeError
        for headers in ({"Authorization": "wrong"}, {"Host": "evil.test"}, {"Origin": "http://evil.test"}):
            with self.assertRaises(WSServerHandshakeError):
                await self.http.ws_connect(self.base + f"/v1/calls/{identity}/control", headers=headers)
        self.assertIsNone(self.service.calls[identity].control)

    async def test_two_calls_limit_and_unknown_fields(self):
        await self.reserve()
        await self.reserve()
        async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4())}) as response:
            self.assertEqual(response.status, 503)
        async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4()), "model": "malicious"}) as response:
            self.assertEqual(response.status, 400)

    async def test_repeated_barge_in_same_playback_epoch_and_stale_release(self):
        identity = await self.reserve()
        call = self.service.calls[identity]
        for generation in (1, 2):
            call.message({"type": "cancel", "call_id": identity, "epoch": 0, "media_generation": generation})
            self.assertEqual(call.generation, generation)
        call.message({"type": "cancel", "call_id": identity, "epoch": 0, "media_generation": 1})
        self.assertEqual(call.generation, 2)
        with self.assertRaises(SpeechFailure):
            call.message({"type": "speak", "call_id": identity, "epoch": 0, "media_generation": 1,
                "utterance_id": str(uuid.uuid4()), "response_id": "r1", "text": "stale", "verify_readback": False})
        self.assertEqual(self.engine.started, [])

    async def test_unready_never_reserves_or_runs_synthesis(self):
        self.engine.ready = False
        async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4())}) as response:
            self.assertEqual(response.status, 503)
        self.assertEqual(self.service.calls, {})

    async def connected(self):
        identity = await self.reserve()
        ws = await self.http.ws_connect(self.base + f"/v1/calls/{identity}/control", heartbeat=1)
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.peers.append(peer)
        peer.addTrack(AudioStreamTrack())
        channel = peer.createDataChannel("oai-events")
        client_events = []
        channel.on("message", lambda raw: client_events.append(json.loads(raw)))
        await ws.send_json({"type": "event", "call_id": identity, "event": {"type": "session.updated"}})
        incoming = asyncio.Queue()
        @peer.on("track")
        def track(track):
            incoming.put_nowait(track)
        await peer.setLocalDescription(await peer.createOffer())
        async with self.http.post(self.base + f"/v1/calls/{identity}/offer", json={"sdp": peer.localDescription.sdp}) as response:
            self.assertEqual(response.status, 200)
            answer = await response.json()
        await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
        track = await asyncio.wait_for(incoming.get(), 3)
        for _ in range(150):
            if channel.readyState == "open" and any(e.get("type") == "session.updated" for e in client_events):
                return identity, ws, peer, channel, track
            await asyncio.sleep(.02)
        self.fail("real loopback WebRTC data channel did not open")

    async def test_real_webrtc_media_and_client_commands_are_inert(self):
        identity, ws, peer, channel, track = await self.connected()
        spoof = {"type": "speak", "call_id": identity, "utterance_id": str(uuid.uuid4()),
            "response_id": "r1", "epoch": 0, "media_generation": 0, "text": "spoof", "verify_readback": False}
        channel.send(json.dumps(spoof))
        await asyncio.sleep(.05)
        self.assertEqual(self.engine.started, [])
        spoof["text"] = "fixture speech"
        await ws.send_json(spoof)
        types = set()
        async def control():
            while "playback_finished" not in types:
                message = await ws.receive_json(timeout=3)
                types.add(message["type"])
        async def receive():
            heard = False
            for _ in range(100):
                frame = await asyncio.wait_for(track.recv(), 3)
                heard |= bool(abs(frame.to_ndarray().astype("int32")).max() > 100)
                if heard and "playback_finished" in types:
                    return heard
            return heard
        done, heard = await asyncio.gather(control(), receive())
        self.assertTrue(heard)
        self.assertIn("input_audio", types)
        self.assertIn("playback_started", types)
        self.assertEqual(self.engine.started, ["fixture speech"])
        await ws.close()
        for _ in range(50):
            if identity not in self.service.calls:
                break
            await asyncio.sleep(.01)
        self.assertNotIn(identity, self.service.calls)

    async def test_expired_held_readback_cannot_play(self):
        identity = await self.reserve()
        call = self.service.calls[identity]
        u = {"utterance_id": str(uuid.uuid4()), "response_id": "r1", "epoch": 0,
            "media_generation": 0, "held": b"\0\0", "held_until": time.monotonic() - 1}
        call.utterance = u
        with self.assertRaises(SpeechFailure):
            call.message({"type": "release_readback", "call_id": identity,
                **{k: u[k] for k in ("utterance_id", "response_id", "epoch", "media_generation")}})
        self.assertTrue(call.track.queue.empty())

    async def test_readback_is_held_until_explicit_verified_release(self):
        identity, ws, peer, channel, track = await self.connected()
        u = {"utterance_id": str(uuid.uuid4()), "response_id": "r1", "epoch": 0, "media_generation": 0}
        await ws.send_json({"type": "speak", "call_id": identity, **u, "text": "Do not delete production.", "verify_readback": True})
        total = 0
        while True:
            message = await ws.receive_json(timeout=3)
            self.assertNotEqual(message["type"], "playback_started")
            if message["type"] == "readback_audio":
                total += len(base64.b64decode(message["audio"]))
                if message["final"]:
                    break
        self.assertGreater(total, 0)
        self.assertTrue(self.service.calls[identity].track.queue.empty())
        await ws.send_json({"type": "release_readback", "call_id": identity, **u})
        while True:
            message = await ws.receive_json(timeout=3)
            if message["type"] == "playback_started":
                break
        await ws.close()

    async def test_hung_owned_child_is_terminated_on_cancel(self):
        engine = ResidentEngine("unused")
        engine.process = engine.context.Process(target=stuck_child, args=(engine.commands, engine.output))
        engine.process.start()
        engine.ready = True
        stream = engine.stream("test", "test")
        await asyncio.wait_for(anext(stream), 5)
        started = time.monotonic()
        await stream.aclose()
        await engine.close()
        self.assertFalse(engine.process.is_alive())
        self.assertFalse(engine.ready)
        self.assertLess(time.monotonic() - started, 5)

    async def test_node_adapter_and_real_worker_interoperate_over_webrtc(self):
        with tempfile.TemporaryDirectory() as root:
            key = Path(root) / "key"
            key.write_text("a" * 48)
            key.chmod(0o600)
            child = await asyncio.create_subprocess_exec(shutil.which("node"),
                str(Path(__file__).with_name("test_node_bridge.cjs")), self.base, str(key),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                first = await asyncio.wait_for(child.stdout.readline(), 5)
                url = json.loads(first)["url"]
                peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
                self.peers.append(peer)
                peer.addTrack(AudioStreamTrack())
                channel = peer.createDataChannel("oai-events")
                events, incoming = [], asyncio.Queue()
                channel.on("message", lambda raw: events.append(json.loads(raw)))
                peer.on("track", lambda track: incoming.put_nowait(track))
                await peer.setLocalDescription(await peer.createOffer())
                headers = {"Authorization": "Bearer fixture-only"}
                async with self.http.post(url + "/offer", headers=headers, json={"sdp": peer.localDescription.sdp}) as response:
                    self.assertEqual(response.status, 200)
                    answer = await response.json()
                await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
                track = await asyncio.wait_for(incoming.get(), 3)
                for _ in range(150):
                    if any(e["type"] == "session.updated" for e in events):
                        break
                    await asyncio.sleep(.02)
                self.assertTrue(any(e["type"] == "session.updated" for e in events), "startup event must survive data-channel negotiation")
                async with self.http.post(url + "/reply", headers=headers, json={}) as response:
                    self.assertEqual(response.status, 200)
                heard = False
                for _ in range(100):
                    frame = await asyncio.wait_for(track.recv(), 3)
                    heard |= bool(abs(frame.to_ndarray().astype("int32")).max() > 100)
                    if heard and any(e["type"] == "output_audio_buffer.stopped" for e in events):
                        break
                self.assertTrue(heard)
                self.assertTrue(any(e["type"] == "response.created" and e["response"]["metadata"]["voice_playback_epoch"] == "0" for e in events))
                self.assertEqual(self.engine.started, ["Synthetic integrated speech."])
            finally:
                child.terminate()
                try:
                    await asyncio.wait_for(child.communicate(), 5)
                except TimeoutError:
                    child.kill()
                    await child.communicate()

    async def test_cancel_interrupts_a_hung_active_stream_without_caller_aclose(self):
        engine = ResidentEngine("unused")
        engine.process = engine.context.Process(target=stuck_child, args=(engine.commands, engine.output))
        engine.process.start()
        engine.ready = True
        stream = engine.stream("test", "test")
        try:
            await asyncio.wait_for(anext(stream), 5)
            engine.cancel()
            with self.assertRaises(SpeechFailure):
                await asyncio.wait_for(anext(stream), 3)
            self.assertFalse(engine.ready)
        finally:
            await stream.aclose()
            await engine.close()
        self.assertFalse(engine.process.is_alive())


class PolicyTests(unittest.TestCase):
    def test_explicit_device_never_falls_back(self):
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False), backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)))
        self.assertEqual(choose_device("auto", torch), "cpu")
        with self.assertRaises(SpeechFailure):
            choose_device("cuda", torch)

    def test_stalled_vendor_sink_is_bounded(self):
        import threading
        import torch
        output = Queue(maxsize=1)
        output.put("full")
        sink = BoundedStreamer(output, threading.Event(), "id")
        with self.assertRaises(SpeechFailure):
            sink.put(torch.zeros((1, 2400)), torch.tensor([0]))
        self.assertEqual(output.qsize(), 1)

    def test_unsafe_credential_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            p = Path(root) / "key"
            p.write_text("a" * 48)
            p.chmod(0o600)
            self.assertEqual(credential(str(p)), "a" * 48)
            p.chmod(0o644)
            with self.assertRaises(SpeechFailure):
                credential(str(p))


if __name__ == "__main__":
    unittest.main()
