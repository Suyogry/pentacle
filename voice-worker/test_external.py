import asyncio
import base64
import time
import unittest
import uuid
from aiohttp import web
from external import ExternalEngine
from engine import SpeechFailure


class ExternalTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pause, self.redirect, self.wrong_model = False, False, False
        self.outside = 0
        app = web.Application()
        async def health(request):
            self.assertEqual(request.headers.get("Authorization"), "Bearer private-fixture")
            return web.json_response({"protocol": 1, "ready": True, "model": "wrong" if self.wrong_model else "microsoft/VibeVoice-1.5B",
                                      "revision": "fixture-revision", "sample_rate": 24000})
        async def synthesis(request):
            if self.redirect:
                raise web.HTTPFound("/outside")
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for message in ws:
                value = message.json()
                if value["type"] == "synthesize":
                    await ws.send_json({"type": "audio", "utterance_id": value["utterance_id"], "audio": base64.b64encode(b"\0\x10" * 1200).decode()})
                    if not self.pause:
                        await ws.send_json({"type": "finished", "utterance_id": value["utterance_id"]})
            return ws
        async def outside(request):
            self.outside += 1
            return web.Response()
        app.router.add_get("/v1/synthesis/health", health)
        app.router.add_get("/v1/synthesis", synthesis)
        app.router.add_get("/outside", outside)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await self.site.start()
        port = self.site._server.sockets[0].getsockname()[1]
        self.engine = ExternalEngine(f"http://127.0.0.1:{port}", "private-fixture", "fixture-revision")

    async def asyncTearDown(self):
        await self.engine.close()
        await self.runner.cleanup()

    async def test_explicit_model_and_format_are_required(self):
        self.wrong_model = True
        with self.assertRaises(SpeechFailure):
            await self.engine.start()
        self.assertFalse(self.engine.ready)

    async def test_valid_protocol_warmup_and_speech(self):
        await self.engine.start()
        self.assertTrue(self.engine.ready)
        chunks = [c async for c in self.engine.stream(str(uuid.uuid4()), "Synthetic speech.")]
        self.assertEqual(sum(map(len, chunks)), 2400)

    async def test_websocket_redirect_is_refused_before_target_effect(self):
        self.redirect = True
        with self.assertRaises(SpeechFailure):
            await self.engine.start()
        self.assertEqual(self.outside, 0)

    async def test_unconfirmed_cancel_is_bounded_and_requires_restart(self):
        await self.engine.start()
        self.pause = True
        stream = self.engine.stream(str(uuid.uuid4()), "Cancel test.")
        await anext(stream)
        started = time.monotonic()
        self.engine.cancel()
        with self.assertRaises(SpeechFailure):
            await asyncio.wait_for(anext(stream), 3)
        self.assertLess(time.monotonic() - started, 3)
        self.assertFalse(self.engine.ready)


if __name__ == "__main__":
    unittest.main()
