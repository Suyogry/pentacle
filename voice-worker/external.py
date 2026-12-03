"""Optional synthesis service contract. Never owns or kills its runtime."""
import asyncio
import base64
import ipaddress
import json
import time
import uuid
from urllib.parse import urlsplit
import aiohttp
from engine import MAX_AUDIO, SpeechFailure


class ExternalEngine:
    def __init__(self, url, token, revision):
        parsed = urlsplit(url)
        if parsed.scheme != "http" or not ipaddress.ip_address(parsed.hostname).is_loopback or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise SpeechFailure("speech_external_url_invalid")
        if not revision or len(revision) > 160:
            raise SpeechFailure("speech_external_revision_required")
        self.url, self.token, self.revision = url, token, revision
        self.active, self.ready, self.ws = None, False, None
        self.info = {"model": "microsoft/VibeVoice-1.5B", "device": "external", "reason": "speech_external_unready"}
        self.session = None
        self.cancel_requested = False
        self.cancel_task = None
        self.connect_task = None

    async def start(self):
        trace = aiohttp.TraceConfig()
        async def reject_redirect(*args):
            raise SpeechFailure("speech_external_redirect_refused")
        trace.on_request_redirect.append(reject_redirect)
        self.session = aiohttp.ClientSession(headers={"Authorization": "Bearer " + self.token},
            timeout=aiohttp.ClientTimeout(total=5), trace_configs=[trace])
        async with self.session.get(self.url + "/v1/synthesis/health", allow_redirects=False) as response:
            if response.status != 200:
                raise SpeechFailure("speech_external_unready")
            raw = bytearray()
            async for chunk in response.content.iter_chunked(4096):
                raw.extend(chunk)
                if len(raw) > 4096:
                    raise SpeechFailure("speech_external_unready")
            value = json.loads(raw)
        if value.get("protocol") != 1 or value.get("ready") is not True or value.get("model") != self.info["model"] or value.get("revision") != self.revision or value.get("sample_rate") != 24000:
            raise SpeechFailure("speech_external_incompatible")
        self.ready = True
        started, first, size = time.monotonic(), None, 0
        async for audio in self.stream(str(uuid.uuid4()), "Pentacle is ready to speak."):
            first = first or time.monotonic()
            size += len(audio)
        self.info.update(reason=None, first_chunk_ms=round((first - started) * 1000),
                         real_time_factor=round((time.monotonic() - started) / (size / 48000), 3))

    async def stream(self, identity, text):
        if not self.ready or self.active is not None:
            raise SpeechFailure("speech_external_unready")
        if not isinstance(text, str) or not text.strip() or len(text) > 1600:
            raise SpeechFailure("speech_text_invalid")
        self.active, self.cancel_requested = identity, False
        finished, total = False, 0
        try:
            self.connect_task = asyncio.ensure_future(self.session.ws_connect(self.url.replace("http:", "ws:", 1) + "/v1/synthesis", max_msg_size=16384, heartbeat=2.5))
            self.ws = await self.connect_task
            if self.cancel_requested:
                finished = True
                return
            await self.ws.send_json({"type": "synthesize", "utterance_id": identity, "text": text})
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                msg = await asyncio.wait_for(self.ws.receive(), 2 if self.cancel_requested else max(.01, deadline - time.monotonic()))
                if msg.type != aiohttp.WSMsgType.TEXT:
                    raise SpeechFailure("speech_external_lost")
                value = json.loads(msg.data)
                if value.get("utterance_id") != identity:
                    raise SpeechFailure("speech_identity_invalid")
                kind = value.get("type")
                if self.cancel_requested:
                    if kind != "cancelled":
                        raise SpeechFailure("speech_external_cancel_unconfirmed")
                    finished = True
                    return
                if kind == "finished" and set(value) == {"type", "utterance_id"} and total:
                    finished = True
                    return
                if kind != "audio" or set(value) != {"type", "utterance_id", "audio"}:
                    raise SpeechFailure("speech_external_protocol")
                audio = base64.b64decode(value["audio"], validate=True)
                total += len(audio)
                if not audio or len(audio) % 2 or len(audio) > 4800 or total > MAX_AUDIO:
                    raise SpeechFailure("speech_audio_invalid")
                yield audio
            raise SpeechFailure("speech_generation_timeout")
        except SpeechFailure:
            raise
        except Exception:
            raise SpeechFailure("speech_external_unavailable") from None
        finally:
            if self.cancel_task:
                self.cancel_task.cancel()
                self.cancel_task = None
            if not finished:
                self.ready = False
                self.info["reason"] = "speech_external_restart_required"
            if self.ws:
                await self.ws.close()
            self.ws, self.active = None, None
            self.connect_task = None

    def cancel(self):
        if self.cancel_requested:
            return
        self.cancel_requested = True
        async def bounded_cancel():
            started = time.monotonic()
            try:
                if self.ws and not self.ws.closed:
                    await asyncio.wait_for(self.ws.send_json({"type": "cancel", "utterance_id": self.active}), .5)
                await asyncio.sleep(max(0, 2 - (time.monotonic() - started)))
            except asyncio.CancelledError:
                return
            except Exception:
                pass
            if self.active:
                self.ready = False
                self.info["reason"] = "speech_external_cancel_unconfirmed"
                if self.connect_task and not self.connect_task.done():
                    self.connect_task.cancel()
                if self.ws:
                    await self.ws.close()
        self.cancel_task = asyncio.create_task(bounded_cancel())

    async def close(self):
        self.ready = False
        if self.ws:
            await self.ws.close()
        if self.session:
            await self.session.close()
