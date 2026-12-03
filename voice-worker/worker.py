"""Private loopback WebRTC media service. Conversation authority stays in Node."""
import asyncio
import base64
from fractions import Fraction
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import time
import uuid

from aiohttp import web, WSMsgType
from aiortc import AudioStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from av import AudioFrame, AudioResampler
from engine import MAX_AUDIO, RATE, ResidentEngine, SpeechFailure

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
ID = re.compile(r"^[A-Za-z0-9_-]{1,160}$")
PASSIVE = {"session.updated", "input_audio_buffer.speech_started",
           "conversation.item.input_audio_transcription.completed", "response.created",
           "response.output_text.done", "output_audio_buffer.started",
           "output_audio_buffer.stopped", "output_audio_buffer.cleared", "error"}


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


class PlaybackTrack(AudioStreamTrack):
    def __init__(self, call):
        super().__init__()
        self.call = call
        self.queue = asyncio.Queue(maxsize=50)  # one second; model IPC holds <=one more
        self.clock = None
        self.pts = 0

    async def recv(self):
        if self.clock is None:
            self.clock = time.monotonic()
        await asyncio.sleep(max(0, self.clock + self.pts / RATE - time.monotonic()))
        data = b"\0" * 960
        while not self.queue.empty():
            utterance, chunk = self.queue.get_nowait()
            if not self.call.current(utterance):
                continue
            if chunk is None:
                self.call.emit("playback_finished", utterance)
                self.call.utterance = None
                continue
            if not utterance.get("started"):
                utterance["started"] = True
                self.call.emit("playback_started", utterance)
            data = chunk.ljust(960, b"\0")
            break
        frame = AudioFrame(format="s16", layout="mono", samples=480)
        frame.planes[0].update(data)
        frame.sample_rate = RATE
        frame.time_base = Fraction(1, RATE)
        frame.pts = self.pts
        self.pts += 480
        return frame

    def clear(self):
        while not self.queue.empty():
            self.queue.get_nowait()


class Call:
    def __init__(self, service, identity):
        self.service, self.id = service, identity
        self.pc = None
        self.control = None
        self.channel = None
        self.pending_events = []
        self.outgoing = asyncio.Queue(maxsize=40)
        self.queued_input_bytes = 0
        self.tasks = set()
        self.closed = False
        self.generation = 0
        self.epoch = 0
        self.utterance = None
        self.track = PlaybackTrack(self)
        self.used = set()
        self.spawn(self.expire_setup())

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

    def current(self, u):
        return not self.closed and self.utterance is u and u["media_generation"] == self.generation and u["epoch"] == self.epoch

    def envelope(self, kind, **fields):
        return {"type": kind, "call_id": self.id, **fields}

    def emit(self, kind, u=None, **fields):
        if self.closed:
            return
        if u:
            fields.update({k: u[k] for k in ("utterance_id", "response_id", "epoch", "media_generation")})
        if kind == "input_audio":
            self.queued_input_bytes += len(base64.b64decode(fields["audio"]))
            if self.queued_input_bytes > 48000:
                self.spawn(self.close())
                return
        try:
            self.outgoing.put_nowait(self.envelope(kind, **fields))
        except asyncio.QueueFull:
            self.spawn(self.close())

    async def write_control(self):
        try:
            while not self.closed:
                value = await self.outgoing.get()
                await asyncio.wait_for(self.control.send_json(value), 1)
                if value["type"] == "input_audio":
                    self.queued_input_bytes -= len(base64.b64decode(value["audio"]))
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
        resampler = AudioResampler(format="s16", layout="mono", rate=RATE)
        try:
            while not self.closed:
                frame = await track.recv()
                for converted in resampler.resample(frame):
                    raw = converted.to_ndarray().astype("<i2", copy=False).tobytes()
                    for start in range(0, len(raw), 4800):
                        # Forty 20ms messages is <1 second; stalled control is terminal.
                        self.emit("input_audio", audio=base64.b64encode(raw[start:start + 4800]).decode())
        except Exception:
            await self.close()

    def message(self, value):
        if not isinstance(value, dict) or value.get("call_id") != self.id:
            raise SpeechFailure("speech_protocol_invalid")
        kind = value.get("type")
        fields = {
            "event": {"event"},
            "speak": {"utterance_id", "response_id", "epoch", "media_generation", "text", "verify_readback"},
            "cancel": {"epoch", "media_generation"},
            "release_readback": {"utterance_id", "response_id", "epoch", "media_generation"},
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
        for field in ("epoch", "media_generation"):
            if type(value[field]) is not int or not 0 <= value[field] < 2**31:
                raise SpeechFailure("speech_generation_invalid")
        if kind == "cancel":
            if value["media_generation"] <= self.generation:
                return
            if value["epoch"] < self.epoch:
                raise SpeechFailure("speech_generation_invalid")
            self.generation, self.epoch = value["media_generation"], value["epoch"]
            self.cancel()
            self.emit("playback_cleared", epoch=self.epoch, media_generation=self.generation)
            return
        if value["media_generation"] != self.generation or value["epoch"] != self.epoch:
            raise SpeechFailure("speech_generation_invalid")
        if not UUID.fullmatch(value["utterance_id"]) or not ID.fullmatch(value["response_id"]):
            raise SpeechFailure("speech_identity_invalid")
        if kind == "release_readback":
            u = self.utterance
            if not u or any(u[k] != value[k] for k in ("utterance_id", "response_id", "epoch", "media_generation")):
                raise SpeechFailure("speech_identity_invalid")
            if not u.get("held") or u.get("released") or time.monotonic() >= u["held_until"]:
                raise SpeechFailure("speech_readback_expired")
            u["released"] = True
            self.spawn(self.play(u, u.pop("held")))
            return
        if self.utterance or value["utterance_id"] in self.used or len(self.used) >= 512:
            raise SpeechFailure("speech_busy")
        if not isinstance(value["text"], str) or not value["text"].strip() or len(value["text"]) > 1600 or type(value["verify_readback"]) is not bool:
            raise SpeechFailure("speech_text_invalid")
        if self.service.engine.active is not None:
            raise SpeechFailure("speech_busy")
        self.used.add(value["utterance_id"])
        self.utterance = dict(value)
        self.spawn(self.synthesize(self.utterance))

    def cancel(self):
        u, self.utterance = self.utterance, None
        self.track.clear()
        if u and self.service.engine.active == u["utterance_id"]:
            self.service.engine.cancel()
        if u:
            u.pop("held", None)

    async def play(self, u, audio):
        for start in range(0, len(audio), 960):
            if not self.current(u):
                return
            await asyncio.wait_for(self.track.queue.put((u, audio[start:start + 960])), 2)
        if self.current(u):
            await asyncio.wait_for(self.track.queue.put((u, None)), 2)

    async def synthesize(self, u):
        held = bytearray()
        total = 0
        stream = self.service.engine.stream(u["utterance_id"], u["text"])
        try:
            async for audio in stream:
                if not self.current(u):
                    return
                total += len(audio)
                if total > MAX_AUDIO:
                    raise SpeechFailure("speech_audio_limit")
                if u["verify_readback"]:
                    held.extend(audio)
                    self.emit("readback_audio", u, audio=base64.b64encode(audio).decode(), final=False)
                else:
                    await self.queue_pcm(u, audio)
            if not self.current(u):
                return
            if not total:
                raise SpeechFailure("speech_empty")
            if u["verify_readback"]:
                u["held"], u["held_until"] = bytes(held), time.monotonic() + 12
                self.emit("readback_audio", u, audio="", final=True)
                await asyncio.sleep(12)
                if self.current(u) and not u.get("released"):
                    self.cancel()
                    self.emit("fault", code="speech_readback_expired")
            else:
                await self.queue_pcm(u, b"", final=True)
                await asyncio.wait_for(self.track.queue.put((u, None)), 2)
        except Exception:
            if self.current(u):
                self.emit("fault", code="speech_generation_failed")
                await self.close()
        finally:
            await stream.aclose()
            held.clear()

    async def queue_pcm(self, u, audio, final=False):
        data = u.pop("tail", b"") + audio
        complete = len(data) if final else len(data) // 960 * 960
        for start in range(0, complete, 960):
            if not self.current(u):
                return
            await asyncio.wait_for(self.track.queue.put((u, data[start:min(start + 960, complete)])), 2)
        u["tail"] = data[complete:]

    async def close(self):
        if self.closed:
            return
        self.closed = True
        self.cancel()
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
    def __init__(self, engine, token, host):
        self.engine, self.token, self.host = engine, token, host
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
        app.on_startup.append(self.start_monitor)
        return app

    async def start_monitor(self, app):
        async def monitor():
            while True:
                await asyncio.sleep(.1)
                if not self.engine.ready:
                    await asyncio.gather(*(call.close() for call in list(self.calls.values())))
        self.monitor = asyncio.create_task(monitor())

    def lookup(self, request):
        call = self.calls.get(request.match_info["id"])
        if not call:
            raise web.HTTPNotFound()
        return call

    async def health(self, request):
        return web.json_response({"protocol": 1, "ready": self.engine.ready,
                                  "engine": "vibevoice", **self.engine.info})

    async def reserve(self, request):
        value = await request.json()
        if set(value) != {"call_id"} or not isinstance(value["call_id"], str) or not UUID.fullmatch(value["call_id"]):
            raise SpeechFailure("speech_identity_invalid")
        if not self.engine.ready or len(self.calls) >= 2:
            raise web.HTTPServiceUnavailable()
        if value["call_id"] in self.calls:
            raise web.HTTPConflict()
        self.calls[value["call_id"]] = Call(self, value["call_id"])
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
        self.monitor.cancel()
        await asyncio.gather(self.monitor, return_exceptions=True)
        await asyncio.gather(*(call.close() for call in list(self.calls.values())))
        await self.engine.close()


def main():
    host = os.environ.get("PENTACLE_SPEECH_BIND", "127.0.0.1")
    if not ipaddress.ip_address(host).is_loopback:
        raise SpeechFailure("speech_loopback_required")
    port = int(os.environ.get("PENTACLE_SPEECH_PORT", "7795"))
    token = credential(os.environ["PENTACLE_SPEECH_TOKEN_FILE"])
    selected = os.environ.get("PENTACLE_SPEECH_MODEL", "realtime-0.5b")
    if selected == "realtime-0.5b":
        engine = ResidentEngine(os.environ["PENTACLE_SPEECH_ASSETS"], os.environ.get("PENTACLE_SPEECH_DEVICE", "auto"))
    elif selected == "external-1.5b":
        from external import ExternalEngine
        engine = ExternalEngine(os.environ["PENTACLE_SPEECH_EXTERNAL_URL"],
            credential(os.environ["PENTACLE_SPEECH_EXTERNAL_TOKEN_FILE"]), os.environ["PENTACLE_SPEECH_EXTERNAL_REVISION"])
    else:
        raise SpeechFailure("speech_model_invalid")
    wire_host = ("[" + host + "]" if ":" in host else host) + ":" + str(port)
    async def app():
        service = Service(engine, token, wire_host)
        try:
            await engine.start()
        except BaseException as error:
            await engine.close()
            if isinstance(error, asyncio.CancelledError):
                raise
            raise SpeechFailure("speech_start_failed") from None
        return service.app()
    web.run_app(app(), host=host, port=port, access_log=None, print=None)


if __name__ == "__main__":
    main()
