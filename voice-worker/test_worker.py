import asyncio
import base64
from fractions import Fraction
import json
from pathlib import Path
import tempfile
import unittest
import uuid

from aiohttp import ClientSession, web
from aiortc import MediaStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from av import AudioFrame
from endpoint import Endpointer, FRAME_BYTES, VAD_FRAME_BYTES
from worker import Service, SpeechFailure, credential, frame_bytes

LOUD = (b"\x00\x40" * (FRAME_BYTES // 2))
QUIET = b"\0" * FRAME_BYTES


class EnergyVad:
    """Deterministic stand-in: a 16 kHz frame is speech when it is not silent."""

    def is_speech(self, frame, rate):
        assert rate == 16000 and len(frame) == VAD_FRAME_BYTES
        return any(frame)


def level(db):
    """A constant 16 kHz VAD frame at roughly `db` dBFS."""
    value = int(32768 * 10 ** (db / 20))
    return value.to_bytes(2, "little", signed=True) * (VAD_FRAME_BYTES // 2)


VOICED16 = level(-20)  # well above every floor


def run(pattern, tuning=None, playing=None, voiced16=VOICED16):
    events = []
    endpoint = Endpointer(lambda frame: any(frame), lambda kind, **f: events.append((kind, f)), tuning,
                          new_id=iter(f"u{i}" for i in range(100)).__next__, playing=playing)
    for voiced in pattern:
        endpoint.push(LOUD if voiced else QUIET, voiced16 if voiced else b"\0" * VAD_FRAME_BYTES)
    return events


def captured(events, utterance):
    return sum(len(f["audio"]) for k, f in events if k == "utterance_audio" and f["utterance_id"] == utterance) // FRAME_BYTES


class EndpointTests(unittest.TestCase):
    def test_silence_and_short_blips_create_no_utterance(self):
        self.assertEqual(run([0] * 200), [])
        self.assertEqual(run([1, 1, 0, 0, 0, 1, 0, 0, 0, 0] * 20), [])
        self.assertEqual(run(([1] * 7 + [0] * 3) * 20), [], "7 voiced of 10 is a blip, not speech")

    def test_onset_needs_eight_of_ten_and_includes_bounded_preroll(self):
        events = run([0] * 40 + [1, 1, 0, 1, 1, 1, 0, 1, 1, 1] + [1] * 20 + [0] * 45)
        kinds = [k for k, _ in events]
        self.assertEqual(kinds[0], "speech_started")
        self.assertEqual(kinds[-1], "speech_stopped")
        self.assertEqual(events[-1][1], {"utterance_id": "u0", "reason": "silence"})
        # 30 preroll frames (600 ms, including the onset window) + 20 voiced + 45 trailing.
        self.assertEqual(captured(events, "u0"), 30 + 20 + 45)

    def test_quiet_frames_never_start_speech(self):
        # The VAD may call low-level noise speech; below the floor it never counts.
        self.assertEqual(run([1] * 200, voiced16=level(-60)), [])
        self.assertEqual(run([1] * 20 + [0] * 45, voiced16=level(-50))[0][0], "speech_started")

    def test_a_quick_answer_right_after_playback_counts_but_quiet_echo_does_not(self):
        tail = lambda: "tail"
        self.assertEqual(run([1] * 10 + [0] * 60, playing=tail)[0][0], "speech_started", "a short loud answer")
        self.assertEqual(run([1] * 40 + [0] * 60, playing=tail, voiced16=level(-40)), [], "quiet echo in the tail")

    def test_after_playback_the_utterance_omits_older_preroll(self):
        events = run([0] * 40 + [1] * 15 + [0] * 45, playing=lambda: "playing")
        self.assertEqual(captured(events, "u0"), 20 + 45, "only the onset window, not 600 ms of the companion's audio")
        events = run([0] * 40 + [1] * 8 + [0] * 45, playing=lambda: "tail")
        self.assertEqual(captured(events, "u0"), 10 + 45)

    def test_onset_is_stricter_while_the_companion_is_playing(self):
        playing = lambda: "playing"
        self.assertEqual(run([1] * 12 + [0] * 60, playing=playing), [], "12 voiced frames do not interrupt playback")
        self.assertEqual(run([1] * 40 + [0] * 60, playing=playing, voiced16=level(-40)), [],
                         "speech below the playback floor does not interrupt (echo)")
        self.assertEqual(run([1] * 15 + [0] * 60, playing=playing)[0][0], "speech_started")
        self.assertEqual(run([1] * 40 + [0] * 60, voiced16=level(-40))[0][0], "speech_started",
                         "the same level starts speech when nothing is playing")

    def test_trailing_silence_threshold_and_mid_utterance_pause(self):
        events = run([1] * 8 + [0] * 44 + [1] * 5 + [0] * 44)
        self.assertNotIn("speech_stopped", [k for k, _ in events])
        events = run([1] * 8 + [0] * 45)
        self.assertEqual([k for k, _ in events][-1], "speech_stopped")

    def test_maximum_utterance_is_reported_not_split(self):
        events = run([1] * 120, {"max_frames": 100})
        stops = [f for k, f in events if k == "speech_stopped"]
        self.assertEqual(stops[0], {"utterance_id": "u0", "reason": "max_duration"})
        self.assertEqual(captured(events, "u0"), 100)

    def test_reset_drops_capture_without_audio(self):
        events = []
        endpoint = Endpointer(lambda frame: any(frame), lambda kind, **f: events.append(kind), {"batch_frames": 100})
        for _ in range(9):
            endpoint.push(LOUD, VOICED16)
        endpoint.reset()
        self.assertEqual(events, ["speech_started"])
        with self.assertRaises(ValueError):
            endpoint.push(LOUD[:10], b"")

    def test_real_webrtc_vad_classifies_silence_and_noise_as_non_speech(self):
        import random
        import webrtcvad
        from worker import VAD_MODE
        vad = webrtcvad.Vad(VAD_MODE)  # the worker's mode
        self.assertEqual(run_with(lambda f: vad.is_speech(f, 16000), [b"\0" * VAD_FRAME_BYTES] * 100), [])
        rng = random.Random(7)
        for db in (-60, -50, -40):
            scale = 32768 * 10 ** (db / 20)
            noise = [b"".join(max(-32768, min(32767, int(rng.gauss(0, 1) * scale))).to_bytes(2, "little", signed=True)
                              for _ in range(VAD_FRAME_BYTES // 2)) for _ in range(150)]
            self.assertEqual(run_with(lambda f: vad.is_speech(f, 16000), noise), [], f"white noise at {db} dBFS")


class PlaybackStateTests(unittest.TestCase):
    def test_playing_covers_queued_audio_and_the_echo_tail(self):
        import time
        from worker import ECHO_TAIL, PlaybackTrack
        track = PlaybackTrack(object())
        self.assertIsNone(track.playing())
        track.queue.append(({}, QUIET))
        self.assertEqual(track.playing(), "playing")
        track.queue.clear()
        track.last_audio = time.monotonic()
        self.assertEqual(track.playing(), "tail", "echo of the last frame may still arrive")
        track.last_audio = time.monotonic() - ECHO_TAIL - 0.1
        self.assertIsNone(track.playing())

    def test_sending_a_frame_starts_the_echo_tail(self):
        import asyncio as aio
        from worker import PlaybackTrack

        class Call:
            generation = 0
            def emit(self, *a, **k): pass
            def progress(self): pass
            def finished(self, *a): pass
        track = PlaybackTrack(Call())
        track.queue.append(({"generation": 0, "segment_id": "s", "started": True, "frames": 0}, LOUD))
        aio.run(track.recv())
        self.assertEqual(track.queue, [])
        self.assertEqual(track.playing(), "tail", "the frame just sent may echo back")


def run_with(is_speech, frames16):
    events = []
    endpoint = Endpointer(is_speech, lambda kind, **f: events.append(kind))
    for frame in frames16:
        endpoint.push(QUIET, frame)
    return events


class ScriptedMic(MediaStreamTrack):
    """48 kHz client microphone: `loud_frames` of signal, then silence."""
    kind = "audio"

    def __init__(self, loud_frames):
        super().__init__()
        self.loud_frames, self.pts = loud_frames, 0

    async def recv(self):
        await asyncio.sleep(0.02)
        samples = 960
        frame = AudioFrame(format="s16", layout="mono", samples=samples)
        # A 1 kHz square tone: a constant (DC) level would not survive the Opus codec.
        tone = (b"\x00\x30" * 24 + b"\x00\xd0" * 24) * (samples // 48)
        frame.planes[0].update(tone if self.pts < self.loud_frames * samples else b"\0\0" * samples)
        frame.sample_rate, frame.time_base, frame.pts = 48000, Fraction(1, 48000), self.pts
        self.pts += samples
        return frame


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.service = Service("a" * 48, "pending", EnergyVad)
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
        async with self.http.get(self.base + "/v1/health") as response:
            self.assertEqual(await response.json(), {"protocol": 2, "ready": True, "role": "media", "endpointing": "webrtcvad"})

    async def test_call_endpoint_follows_its_own_playback(self):
        from worker import Call
        call = Call(self.service, "c-playing", EnergyVad)
        try:
            self.assertIsNone(call.endpoint.playing())
            call.track.queue.append(({"generation": 0}, QUIET))
            self.assertEqual(call.endpoint.playing(), "playing", "queued speech makes onset strict")
        finally:
            await call.close()

    async def test_two_calls_limit_and_unknown_fields(self):
        await self.reserve()
        await self.reserve()
        async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4())}) as response:
            self.assertEqual(response.status, 503)
        async with self.http.post(self.base + "/v1/calls", json={"call_id": str(uuid.uuid4()), "model": "malicious"}) as response:
            self.assertEqual(response.status, 400)

    async def test_playback_generation_fencing_and_bounds(self):
        identity = await self.reserve()
        call = self.service.calls[identity]
        play = lambda segment, generation, audio, final=False: call.message({"type": "play", "call_id": identity,
            "segment_id": segment, "generation": generation, "audio": base64.b64encode(audio).decode(), "final": final})
        a = str(uuid.uuid4())
        play(a, 0, LOUD * 2)
        self.assertEqual(len(call.track.queue), 2)
        call.message({"type": "clear", "call_id": identity, "generation": 1})
        self.assertEqual(call.track.queue, [])
        play(a, 0, LOUD)  # late audio for the fenced generation is dropped
        self.assertEqual(call.track.queue, [])
        call.message({"type": "clear", "call_id": identity, "generation": 1})  # not newer: ignored
        with self.assertRaises(SpeechFailure):
            play(str(uuid.uuid4()), 2, LOUD)  # a generation the server never set
        b = str(uuid.uuid4())
        play(b, 1, LOUD[:100])
        play(b, 1, b"", True)
        self.assertEqual(len(call.track.queue), 2, "padded tail frame plus final marker")
        with self.assertRaises(SpeechFailure):
            play(b, 1, LOUD)  # segment already finished
        for bad in (b"\x01", b"\0" * 9602):
            with self.assertRaises(SpeechFailure):
                play(str(uuid.uuid4()), 1, bad)
        with self.assertRaises(SpeechFailure):
            play(str(uuid.uuid4()), 1, b"", True)  # empty segment
        with self.assertRaises(SpeechFailure):
            call.message({"type": "play", "call_id": identity, "segment_id": str(uuid.uuid4()), "generation": 1, "audio": "!!", "final": False})
        with self.assertRaises(SpeechFailure):
            for _ in range(200):
                play(str(uuid.uuid4()), 1, LOUD * 10)
        with self.assertRaises(SpeechFailure):
            call.message({"type": "speak", "call_id": identity, "text": "legacy"})

    async def test_finished_segments_do_not_exhaust_a_long_conversation(self):
        # Regression: one generation lasts a whole Stop-free conversation, so
        # finished segments must stop counting against the live segment limit.
        identity = await self.reserve()
        call = self.service.calls[identity]
        finished = []
        progress = []
        ids = []
        for _ in range(70):
            segment = str(uuid.uuid4())
            ids.append(segment)
            call.message({"type": "play", "call_id": identity, "segment_id": segment, "generation": 0,
                          "audio": base64.b64encode(LOUD[:960]).decode(), "final": True})
            while call.track.queue:
                await call.track.recv()
            while not call.outgoing.empty():
                event = call.outgoing.get_nowait()
                if event["type"] == "playback_finished":
                    finished.append(event["segment_id"])
                elif event["type"] == "playback_progress":
                    progress.append(event)
        self.assertFalse(call.closed)
        # An emptied queue reports cumulative bytes so the controller's
        # outstanding-audio estimate never forgets chunks in transit.
        self.assertEqual(len(progress), 70)
        self.assertEqual(progress[-1], {"type": "playback_progress", "call_id": identity, "generation": 0,
                                        "queued": 0, "received": 70 * 960})
        self.assertEqual(finished, ids)
        self.assertEqual(call.segments, {})
        with self.assertRaises(SpeechFailure):  # a finished id is never reopened
            call.message({"type": "play", "call_id": identity, "segment_id": ids[-1], "generation": 0,
                          "audio": base64.b64encode(LOUD[:960]).decode(), "final": True})
        call.message({"type": "clear", "call_id": identity, "generation": 1})
        self.assertEqual(call.received, 0)

    async def connected(self, mic):
        identity = await self.reserve()
        ws = await self.http.ws_connect(self.base + f"/v1/calls/{identity}/control", heartbeat=1)
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.peers.append(peer)
        peer.addTrack(mic)
        channel = peer.createDataChannel("oai-events")
        client_events = []
        channel.on("message", lambda raw: client_events.append(json.loads(raw)))
        await ws.send_json({"type": "event", "call_id": identity, "event": {"type": "session.updated"}})
        incoming = asyncio.Queue()
        peer.on("track", lambda track: incoming.put_nowait(track))
        await peer.setLocalDescription(await peer.createOffer())
        async with self.http.post(self.base + f"/v1/calls/{identity}/offer", json={"sdp": peer.localDescription.sdp}) as response:
            self.assertEqual(response.status, 200)
            answer = await response.json()
        await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
        track = await asyncio.wait_for(incoming.get(), 3)
        for _ in range(150):
            if channel.readyState == "open" and any(e.get("type") == "session.updated" for e in client_events):
                return identity, ws, channel, track
            await asyncio.sleep(.02)
        self.fail("real loopback WebRTC data channel did not open")

    async def test_real_webrtc_capture_is_endpointed_and_client_messages_are_inert(self):
        identity, ws, channel, track = await self.connected(ScriptedMic(loud_frames=25))
        channel.send(json.dumps({"type": "play", "call_id": identity, "segment_id": str(uuid.uuid4()),
                                 "generation": 0, "audio": base64.b64encode(LOUD).decode(), "final": True}))
        kinds, audio = [], 0
        while "speech_stopped" not in kinds:
            message = await ws.receive_json(timeout=5)
            kinds.append(message["type"])
            if message["type"] == "utterance_audio":
                audio += len(base64.b64decode(message["audio"]))
        self.assertEqual(kinds[0], "speech_started")
        self.assertNotIn("playback_started", kinds, "a client data-channel message never reaches playback")
        self.assertGreaterEqual(audio, 20 * FRAME_BYTES)
        self.assertEqual(audio % FRAME_BYTES, 0)
        await ws.close()

    async def test_real_webrtc_playback_reports_finished_after_every_frame(self):
        identity, ws, channel, track = await self.connected(ScriptedMic(loud_frames=0))
        segment = str(uuid.uuid4())
        for final in (False, True):
            await ws.send_json({"type": "play", "call_id": identity, "segment_id": segment, "generation": 0,
                                "audio": base64.b64encode(LOUD * 5).decode(), "final": final})
        events = {}

        async def control():
            while "playback_finished" not in events:
                message = await ws.receive_json(timeout=3)
                events[message["type"]] = message

        async def receive():
            heard = 0
            for _ in range(150):
                frame = await asyncio.wait_for(track.recv(), 3)
                heard += any(frame_bytes(frame))
                if "playback_finished" in events:
                    break
            return heard
        _, heard = await asyncio.gather(control(), receive())
        self.assertGreater(heard, 0)
        self.assertEqual(events["playback_started"]["segment_id"], segment)
        self.assertEqual(events["playback_finished"]["frames"], 10)
        await ws.close()
        for _ in range(50):
            if identity not in self.service.calls:
                break
            await asyncio.sleep(.01)
        self.assertNotIn(identity, self.service.calls)


    async def test_node_controller_and_real_worker_complete_a_cloud_turn_over_webrtc(self):
        state = await self.node_turn("cloud")
        self.assertEqual((state["cloud_stt"], state["local_stt"], state["local_tts"]), (1, 0, 0))
        self.assertGreater(state["cloud_tts"], 0)

    async def test_node_controller_and_real_worker_complete_a_local_first_turn_through_the_simulator(self):
        state = await self.node_turn("local")
        self.assertEqual(state["routes"], {"stt": "local", "tts": "local"})
        self.assertEqual((state["local_stt"], state["cloud_stt"], state["cloud_tts"]), (1, 0, 0), "no cloud speech request")
        self.assertGreater(state["local_tts"], 0)

    async def test_node_controller_and_real_worker_complete_a_local_realtime_turn_through_the_simulator(self):
        state = await self.node_turn("local-ws")
        self.assertEqual(state["routes"], {"stt": "local", "tts": "local"})
        self.assertEqual((state["local_stt"], state["cloud_stt"], state["cloud_tts"]), (1, 0, 0), "no cloud speech request")
        self.assertGreater(state["local_tts"], 0)

    async def node_turn(self, mode):
        import os
        import shutil
        with tempfile.TemporaryDirectory() as root:
            key = Path(root) / "key"
            key.write_text("a" * 48)
            key.chmod(0o600)
            node = os.environ.get("PENTACLE_TEST_NODE") or shutil.which("node")
            child = await asyncio.create_subprocess_exec(node, str(Path(__file__).with_name("test_node_bridge.cjs")),
                self.base, str(key), mode, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                ready = json.loads(await asyncio.wait_for(child.stdout.readline(), 10))
                self.assertTrue(ready["ready"], "Node probed the real worker's media health")
                peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
                self.peers.append(peer)
                peer.addTrack(ScriptedMic(loud_frames=40))
                channel = peer.createDataChannel("oai-events")
                events, incoming = [], asyncio.Queue()
                channel.on("message", lambda raw: events.append(json.loads(raw)))
                peer.on("track", lambda track: incoming.put_nowait(track))
                await peer.setLocalDescription(await peer.createOffer())
                async with self.http.post(ready["url"] + "/offer", json={"sdp": peer.localDescription.sdp}) as response:
                    self.assertEqual(response.status, 200, await response.text())
                    answer = await response.json()
                await peer.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
                track = await asyncio.wait_for(incoming.get(), 5)
                heard = 0
                for _ in range(600):
                    frame = await asyncio.wait_for(track.recv(), 3)
                    samples = frame_bytes(frame)
                    heard += max(abs(int.from_bytes(samples[i:i + 2], "little", signed=True)) for i in range(0, len(samples), 2)) > 1000
                    if heard > 10 and any(e.get("type") == "output_audio_buffer.stopped" for e in events):
                        break
                async with self.http.get(ready["url"] + "/state") as response:
                    state = await response.json()
                self.assertEqual(len(state["messages"]), 1, state)
                self.assertIn("do not modify production", state["messages"][0])
                self.assertEqual(state["responses"], 2)
                self.assertGreaterEqual(state["stt"][0], 20 * FRAME_BYTES, "endpointed utterance reached STT as one WAV")
                self.assertTrue(any("Pentacle accepted the request" in text for text in state["tts"]))
                self.assertGreater(heard, 10, "receipt speech was audible over the real WebRTC track")
                types = [e.get("type") for e in events]
                for expected in ("session.updated", "input_audio_buffer.speech_started",
                                 "conversation.item.input_audio_transcription.completed", "output_audio_buffer.started"):
                    self.assertIn(expected, types)
                async with self.http.get(ready["url"] + "/close") as response:
                    self.assertEqual((await response.json())["state"], "closed")
                for _ in range(100):
                    if not self.service.calls:
                        break
                    await asyncio.sleep(.02)
                self.assertEqual(self.service.calls, {}, "End released the worker call")
                return state
            finally:
                child.terminate()
                try:
                    await asyncio.wait_for(child.communicate(), 5)
                except TimeoutError:
                    child.kill()
                    await child.communicate()


class PolicyTests(unittest.TestCase):
    def test_unsafe_credential_is_refused(self):
        with tempfile.TemporaryDirectory() as root:
            p = Path(root) / "key"
            p.write_text("a" * 48)
            p.chmod(0o600)
            self.assertEqual(credential(str(p)), "a" * 48)
            p.chmod(0o644)
            with self.assertRaises(SpeechFailure):
                credential(str(p))

    def test_default_port_differs_from_web_host_and_override_wins(self):
        import os
        import re
        from unittest.mock import patch
        import worker

        def bind(extra):
            captured = {}

            def capture(app, **kwargs):
                captured.update(kwargs)

            with tempfile.TemporaryDirectory() as root:
                key = Path(root) / "key"
                key.write_text("a" * 48)
                key.chmod(0o600)
                env = {"PENTACLE_SPEECH_TOKEN_FILE": str(key), **extra}
                with patch.dict(os.environ, env, clear=True), patch.object(worker.web, "run_app", capture):
                    worker.main()
            return captured["host"], captured["port"]

        index = (Path(__file__).resolve().parent.parent / "server" / "index.js").read_text()
        web_port = int(re.search(r"const DEFAULT_PORT = (\d+);", index).group(1))
        self.assertEqual(bind({}), ("127.0.0.1", 7798))
        self.assertNotEqual(bind({})[1], web_port)
        self.assertEqual(bind({"PENTACLE_SPEECH_PORT": "18798"}), ("127.0.0.1", 18798))


if __name__ == "__main__":
    unittest.main()
