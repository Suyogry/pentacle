"""Private loopback WebRTC media service. Speech inference and authority stay elsewhere.

The worker terminates the client's WebRTC call, detects utterance boundaries
locally and plays PCM supplied by the Node host. It runs no speech model.
"""
import asyncio
import base64
import binascii
from collections import deque
from fractions import Fraction
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import time

from aiohttp import web, WSMsgType
from aiortc import AudioStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from av import AudioFrame, AudioResampler
from endpoint import Endpointer, FRAME_BYTES, RATE, VAD_FRAME_BYTES, VAD_RATE

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
PASSIVE = {"session.updated", "input_audio_buffer.speech_started",
           "conversation.item.input_audio_transcription.completed", "response.created",
           "response.output_text.done", "output_audio_buffer.started",
           "output_audio_buffer.stopped", "output_audio_buffer.cleared", "error"}
PLAYBACK_FRAMES = 150      # 3 s hard ceiling; Node keeps <= 2 s outstanding
ECHO_TAIL = 1.0            # s after the last played frame that onset stays strict
VAD_MODE = 3               # webrtcvad's strictest mode: noise is not speech
INPUT_BACKLOG = RATE * 2   # 1 s of unsent captured audio is terminal
MAX_PLAY_CHUNK = 9600      # 200 ms per play message


class SpeechFailure(Exception):
    pass


def credential(filename):
    p = Path(filename)
    stat = p.lstat()
    if not p.is_absolute() or p.is_symlink() or not p.is_file() or stat.st_size > 4096:
        raise SpeechFailure("speech_credential_unsafe")
    if os.name != "nt" and (stat.st_mode & 0o077 or stat.st_uid != os.getuid()):
        raise SpeechFailure("speech_credential_unsafe")
    token = p.read_text().strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,256}", token):
        raise SpeechFailure("speech_credential_invalid")
    return token


def frame_bytes(frame):
    """Exact packed s16 mono samples; plane buffers may carry padding."""
    return bytes(frame.planes[0])[: frame.samples * 2]


class PlaybackTrack(AudioStreamTrack):
    """Plays only the current generation. A final marker is consumed after the
    segment's last audio frame was handed to the encoder, then reported."""

    def __init__(self, call):
        super().__init__()
        self.call = call
        self.queue = []
        self.clock = None
        self.pts = 0
        self.last_audio = None  # monotonic time the last real audio frame was sent

    def playing(self):
        """"playing" while audio is queued, "tail" while its echo may still reach
        the microphone, else None."""
        if self.queue:
            return "playing"
        if self.last_audio is not None and time.monotonic() - self.last_audio < ECHO_TAIL:
            return "tail"
        return None

    async def recv(self):
        if self.clock is None:
            self.clock = time.monotonic()
        await asyncio.sleep(max(0, self.clock + self.pts / RATE - time.monotonic()))
        data = b"\0" * FRAME_BYTES
        while self.queue:
            segment, chunk = self.queue.pop(0)
            if segment["generation"] != self.call.generation:
                continue
            if chunk is None:
                # A finished segment no longer counts against the live limit.
                self.call.finished(segment["segment_id"])
                self.call.emit("playback_finished", segment_id=segment["segment_id"],
                               generation=segment["generation"], frames=segment["frames"])
                if not self.queue:
                    self.call.progress()
                continue
            if not segment["started"]:
                segment["started"] = True
                self.call.emit("playback_started", segment_id=segment["segment_id"], generation=segment["generation"])
            segment["frames"] += 1
            if segment["frames"] % 10 == 0:
                self.call.progress()
            data = chunk
            self.last_audio = time.monotonic()
            break
        frame = AudioFrame(format="s16", layout="mono", samples=FRAME_BYTES // 2)
        frame.planes[0].update(data)
        frame.sample_rate = RATE
        frame.time_base = Fraction(1, RATE)
        frame.pts = self.pts
        self.pts += FRAME_BYTES // 2
        return frame

    def put(self, segment, chunk):
        if len(self.queue) >= PLAYBACK_FRAMES:
            raise SpeechFailure("speech_playback_overflow")
        self.queue.append((segment, chunk))

    def clear(self):
        self.queue.clear()


class Call:
    def __init__(self, service, identity, vad_factory):
        self.service, self.id = service, identity
        self.pc = None
        self.control = None
        self.channel = None
        self.pending_events = []
        self.outgoing = asyncio.Queue(maxsize=80)
        self.queued_input_bytes = 0
        self.tasks = set()
        self.closed = False
        self.generation = 0
        self.segments = {}
        self.retired = deque(maxlen=256)  # recently finished segment ids; never reused
        self.received = 0  # audio bytes accepted for the current generation
        self.track = PlaybackTrack(self)
        vad = vad_factory()
        self.endpoint = Endpointer(lambda frame: vad.is_speech(frame, VAD_RATE), self.endpoint_event,
                                   playing=self.track.playing)
        self.spawn(self.expire_setup())

    def progress(self):
        # Cumulative counters let the controller compute outstanding audio
        # exactly, including chunks still in transit when this was emitted.
        self.emit("playback_progress", generation=self.generation, queued=len(self.track.queue), received=self.received)

    def finished(self, segment_id):
        if self.segments.pop(segment_id, None) is not None:
            self.retired.append(segment_id)

    def spawn(self, operation):
        task = asyncio.create_task(operation)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def expire_setup(self):
        await asyncio.sleep(5)
        if not self.control:
            await self.close()
            return
        await asyncio.sleep(15)
        if not self.pc or self.pc.connectionState != "connected":
            await self.close()

    def endpoint_event(self, kind, **fields):
        if kind == "utterance_audio":
            fields["audio"] = base64.b64encode(fields["audio"]).decode()
        self.emit(kind, **fields)

    def emit(self, kind, **fields):
        if self.closed:
            return
        if kind == "utterance_audio":
            self.queued_input_bytes += len(fields["audio"]) * 3 // 4
            if self.queued_input_bytes > INPUT_BACKLOG:
                self.spawn(self.close())
                return
        try:
            self.outgoing.put_nowait({"type": kind, "call_id": self.id, **fields})
        except asyncio.QueueFull:
            self.spawn(self.close())

    async def write_control(self):
        try:
            while not self.closed:
                value = await self.outgoing.get()
                await asyncio.wait_for(self.control.send_json(value), 1)
                if value["type"] == "utterance_audio":
                    self.queued_input_bytes -= len(value["audio"]) * 3 // 4
        except Exception:
            await self.close()

    async def offer(self, sdp):
        if self.pc or not self.control or not sdp.startswith("v=0") or len(sdp.encode()) > 65536:
            raise SpeechFailure("speech_offer_invalid")
        pc = self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        pc.addTrack(self.track)

        @pc.on("datachannel")
        def channel(channel):
            if channel.label != "oai-events" or self.channel:
                self.spawn(self.close())
                return
            self.channel = channel

            def flush():
                if channel.readyState == "open":
                    for event in self.pending_events:
                        channel.send(json.dumps(event))
                    self.pending_events.clear()
            channel.on("open", flush)
            flush()
            # Intentionally no incoming message handler: client messages grant no authority.

            @channel.on("close")
            def closed():
                self.spawn(self.close())

        @pc.on("track")
        def track(track):
            if track.kind != "audio" or getattr(self, "input_track", None):
                self.spawn(self.close())
                return
            self.input_track = track
            self.spawn(self.read_audio(track))

        @pc.on("connectionstatechange")
        async def state():
            if pc.connectionState in ("closed", "failed"):
                await self.close()

        await asyncio.wait_for(pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="offer")), 5)
        if any(t.kind != "audio" for t in pc.getTransceivers()):
            raise SpeechFailure("speech_offer_invalid")
        await asyncio.wait_for(pc.setLocalDescription(await pc.createAnswer()), 10)
        return pc.localDescription.sdp

    async def read_audio(self, track):
        main = AudioResampler(format="s16", layout="mono", rate=RATE)
        vad = AudioResampler(format="s16", layout="mono", rate=VAD_RATE)
        try:
            while not self.closed:
                frame = await track.recv()
                self.feed(b"".join(frame_bytes(f) for f in main.resample(frame)),
                          b"".join(frame_bytes(f) for f in vad.resample(frame)))
        except Exception:
            await self.close()

    def feed(self, pcm24, pcm16):
        """Pairs the original and VAD copies frame by frame (same duration)."""
        self.buffer24 = getattr(self, "buffer24", b"") + pcm24
        self.buffer16 = getattr(self, "buffer16", b"") + pcm16
        while len(self.buffer24) >= FRAME_BYTES and len(self.buffer16) >= VAD_FRAME_BYTES:
            self.endpoint.push(self.buffer24[:FRAME_BYTES], self.buffer16[:VAD_FRAME_BYTES])
            self.buffer24, self.buffer16 = self.buffer24[FRAME_BYTES:], self.buffer16[VAD_FRAME_BYTES:]
        if len(self.buffer24) > INPUT_BACKLOG or len(self.buffer16) > INPUT_BACKLOG:
            raise SpeechFailure("speech_input_backlog")

    def message(self, value):
        if not isinstance(value, dict) or value.get("call_id") != self.id:
            raise SpeechFailure("speech_protocol_invalid")
        kind = value.get("type")
        fields = {
            "event": {"event"},
            "play": {"segment_id", "generation", "audio", "final"},
            "clear": {"generation"},
        }.get(kind)
        if fields is None or set(value) != fields | {"type", "call_id"}:
            raise SpeechFailure("speech_protocol_invalid")
        if kind == "event":
            event = value["event"]
            if not isinstance(event, dict) or event.get("type") not in PASSIVE:
                raise SpeechFailure("speech_event_invalid")
            if self.channel and self.channel.readyState == "open":
                if self.channel.bufferedAmount > 128 * 1024:
                    raise SpeechFailure("speech_client_stalled")
                self.channel.send(json.dumps(event))
            elif len(self.pending_events) < 16:
                self.pending_events.append(event)
            else:
                raise SpeechFailure("speech_client_stalled")
            return
        generation = value["generation"]
        if type(generation) is not int or not 0 <= generation < 2**31:
            raise SpeechFailure("speech_generation_invalid")
        if kind == "clear":
            if generation <= self.generation:
                return
            self.generation = generation
            self.track.clear()
            self.segments.clear()
            self.received = 0
            self.emit("playback_cleared", generation=generation)
            return
        if generation < self.generation:
            return  # late audio for a fenced generation is dropped silently
        if generation > self.generation:
            raise SpeechFailure("speech_generation_invalid")
        if not isinstance(value["segment_id"], str) or not UUID.fullmatch(value["segment_id"]) or type(value["final"]) is not bool:
            raise SpeechFailure("speech_identity_invalid")
        try:
            audio = base64.b64decode(value["audio"], validate=True)
        except (binascii.Error, ValueError, TypeError):
            raise SpeechFailure("speech_audio_invalid") from None
        if len(audio) % 2 or len(audio) > MAX_PLAY_CHUNK:
            raise SpeechFailure("speech_audio_invalid")
        self.received += len(audio)
        segment = self.segments.get(value["segment_id"])
        if segment is None and value["segment_id"] in self.retired:
            raise SpeechFailure("speech_segment_closed")
        if segment is None:
            if len(self.segments) >= 64:
                raise SpeechFailure("speech_segment_limit")
            segment = self.segments[value["segment_id"]] = {"segment_id": value["segment_id"], "generation": generation,
                                                            "started": False, "frames": 0, "tail": b"", "done": False}
        if segment["done"]:
            raise SpeechFailure("speech_segment_closed")
        data = segment["tail"] + audio
        whole = len(data) // FRAME_BYTES * FRAME_BYTES
        for start in range(0, whole, FRAME_BYTES):
            self.track.put(segment, data[start:start + FRAME_BYTES])
        segment["tail"] = data[whole:]
        if value["final"]:
            if segment["tail"]:
                self.track.put(segment, segment["tail"].ljust(FRAME_BYTES, b"\0"))
                segment["tail"] = b""
            if not segment["frames"] and not any(s is segment for s, _ in self.track.queue):
                raise SpeechFailure("speech_audio_empty")
            segment["done"] = True
            self.track.put(segment, None)

    async def close(self):
        if self.closed:
            return
        self.closed = True
        self.track.clear()
        self.endpoint.reset()
        self.track.stop()
        self.pending_events.clear()
        owned = [task for task in self.tasks if task is not asyncio.current_task()]
        for task in owned:
            task.cancel()
        await asyncio.gather(*owned, return_exceptions=True)
        if self.pc:
            await self.pc.close()
        if self.control:
            await self.control.close()
        self.service.calls.pop(self.id, None)


class Service:
    def __init__(self, token, host, vad_factory):
        self.token, self.host, self.vad_factory = token, host, vad_factory
        self.calls = {}

    def app(self):
        @web.middleware
        async def auth(request, handler):
            if request.headers.getall("Host", []) != [self.host] or "Origin" in request.headers:
                raise web.HTTPForbidden()
            if len(request.headers.getall("Authorization", [])) != 1 or not hmac.compare_digest(request.headers.get("Authorization", ""), "Bearer " + self.token):
                raise web.HTTPUnauthorized()
            try:
                return await handler(request)
            except (SpeechFailure, ValueError, TypeError, KeyError):
                return web.json_response({"error": "speech_request_refused"}, status=400)
        app = web.Application(middlewares=[auth], client_max_size=128 * 1024)
        app.router.add_get("/v1/health", self.health)
        app.router.add_post("/v1/calls", self.reserve)
        app.router.add_post("/v1/calls/{id}/offer", self.offer)
        app.router.add_post("/v1/calls/{id}/close", self.end)
        app.router.add_get("/v1/calls/{id}/control", self.control)
        app.on_cleanup.append(self.cleanup)
        return app

    def lookup(self, request):
        call = self.calls.get(request.match_info["id"])
        if not call:
            raise web.HTTPNotFound()
        return call

    async def health(self, request):
        return web.json_response({"protocol": 2, "ready": True, "role": "media", "endpointing": "webrtcvad"})

    async def reserve(self, request):
        value = await request.json()
        if set(value) != {"call_id"} or not isinstance(value["call_id"], str) or not UUID.fullmatch(value["call_id"]):
            raise SpeechFailure("speech_identity_invalid")
        if len(self.calls) >= 2:
            raise web.HTTPServiceUnavailable()
        if value["call_id"] in self.calls:
            raise web.HTTPConflict()
        self.calls[value["call_id"]] = Call(self, value["call_id"], self.vad_factory)
        return web.json_response({"call_id": value["call_id"]}, status=201)

    async def offer(self, request):
        call = self.lookup(request)
        try:
            value = await request.json()
            if set(value) != {"sdp"} or not isinstance(value["sdp"], str):
                raise SpeechFailure("speech_offer_invalid")
            return web.json_response({"sdp": await call.offer(value["sdp"])})
        except Exception:
            await call.close()
            raise

    async def end(self, request):
        call = self.lookup(request)
        if await request.json() != {}:
            raise SpeechFailure("speech_request_invalid")
        await call.close()
        return web.json_response({"closed": True})

    async def control(self, request):
        call = self.lookup(request)
        if call.control:
            raise web.HTTPConflict()
        ws = call.control = web.WebSocketResponse(max_msg_size=128 * 1024, heartbeat=2.5)
        await ws.prepare(request)
        call.spawn(call.write_control())
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    break
                call.message(json.loads(msg.data))
        except Exception:
            pass
        finally:
            await call.close()
        return ws

    async def cleanup(self, app):
        await asyncio.gather(*(call.close() for call in list(self.calls.values())))


def main():
    import webrtcvad

    host = os.environ.get("PENTACLE_SPEECH_BIND", "127.0.0.1")
    if not ipaddress.ip_address(host).is_loopback:
        raise SpeechFailure("speech_loopback_required")
    port = int(os.environ.get("PENTACLE_SPEECH_PORT", "7798"))
    token = credential(os.environ["PENTACLE_SPEECH_TOKEN_FILE"])
    wire_host = ("[" + host + "]" if ":" in host else host) + ":" + str(port)
    service = Service(token, wire_host, lambda: webrtcvad.Vad(VAD_MODE))
    web.run_app(service.app(), host=host, port=port, access_log=None, print=None)


if __name__ == "__main__":
    main()
