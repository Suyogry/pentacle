"""Wave 2p: `transcribe_blob` tries the companion's speech route first and falls
back to the managed Whisper backend on any failure, inside one verb budget that
fits the client's 120 s wait."""

from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from test_transcribe_blob import _StubPoster, _ok_body, _put_blob, _store
from transcribe import Transcriber, resolve_speech_route, _speech_post, MESSAGE_ROUTE_PATH


class _Speech:
    def __init__(self, status=200, body=None, *, raise_conn=False, on_call=None):
        self.status, self.raise_conn, self.on_call = status, raise_conn, on_call
        self.body = body if body is not None else json.dumps({"text": "from the route", "duration_s": 2.5, "route": "local",
                                                              "model": "speech-route:local"}).encode()
        self.calls = []

    def __call__(self, base, *, data, content_type, timeout):
        self.calls.append({"base": base, "data": data, "content_type": content_type, "timeout": timeout})
        if self.on_call:
            self.on_call()
        if self.raise_conn:
            raise ConnectionError("refused")
        return self.status, self.body


def _subject(store, speech, poster, **kw):
    return Transcriber(store, mic_api="http://127.0.0.1:7780", http_post=poster,
                       speech_route=lambda: "http://127.0.0.1:7795", speech_post=speech, **kw)


def test_speech_route_first_and_whisper_untouched(tmp_path: Path) -> None:
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        speech, poster = _Speech(), _StubPoster(200, _ok_body())
        result = await _subject(store, speech, poster).transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert result == {"text": "from the route", "duration_s": 2.5, "model": "speech-route:local", "vocabulary_version": ""}
        assert speech.calls == [{"base": "http://127.0.0.1:7795", "data": b"m4a-take", "content_type": "audio/mp4", "timeout": 50.0}]
        assert poster.calls == []
    asyncio.run(run())


@pytest.mark.parametrize("speech", [
    _Speech(raise_conn=True), _Speech(status=503), _Speech(status=401), _Speech(body=b"not json"),
    _Speech(body=b"[]"), _Speech(body=json.dumps({"text": 5}).encode()), _Speech(body=json.dumps({}).encode()),
], ids=["connection", "503", "401", "bad-json", "not-object", "text-not-string", "no-text"])
def test_any_route_failure_falls_back_to_whisper_with_fleet(tmp_path: Path, speech) -> None:
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        poster = _StubPoster(200, _ok_body(text="from whisper", vocab="fleet-v9"))
        result = await _subject(store, speech, poster).transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert result["text"] == "from whisper" and result["vocabulary_version"] == "fleet-v9"
        assert len(poster.calls) == 1 and "prompt_profile=fleet" in poster.calls[0]["url"]
    speech.calls = []
    asyncio.run(run())


def test_whisper_errors_keep_their_mapping_after_a_route_failure(tmp_path: Path) -> None:
    from sessions import VerbError
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        with pytest.raises(VerbError) as exc:
            await _subject(store, _Speech(status=502), _StubPoster(413)).transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert exc.value.code == "too_long"
    asyncio.run(run())


def test_a_hanging_route_leaves_whisper_the_rest_of_the_budget(tmp_path: Path) -> None:
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        now = [1000.0]
        def stall():
            now[0] += 50.0
        timeouts = []
        class Poster(_StubPoster):
            def __call__(self, url, *, data, content_type, timeout):
                timeouts.append(timeout)
                return super().__call__(url, data=data, content_type=content_type, timeout=timeout)
        poster = Poster(200, _ok_body())
        t = _subject(store, _Speech(raise_conn=True, on_call=stall), poster, clock=lambda: now[0])
        await t.transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert timeouts == [65.0]
        assert 50.0 + timeouts[0] <= 115.0
        # The floor holds when the attempt overran.
        now2 = [0.0]
        def overrun():
            now2[0] += 110.0
        poster2 = Poster(200, _ok_body())
        timeouts.clear()
        sha2 = await _put_blob(store, b"other-take")
        t2 = _subject(store, _Speech(raise_conn=True, on_call=overrun), poster2, clock=lambda: now2[0])
        await t2.transcribe_blob(request_id="r2", blob_sha=sha2, mime="audio/mp4")
        assert timeouts == [10.0]
    asyncio.run(run())


def test_unset_route_keeps_todays_whisper_path_and_timeout(tmp_path: Path) -> None:
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        timeouts = []
        class Poster(_StubPoster):
            def __call__(self, url, *, data, content_type, timeout):
                timeouts.append(timeout)
                return super().__call__(url, data=data, content_type=content_type, timeout=timeout)
        speech = _Speech()
        t = Transcriber(store, mic_api="http://127.0.0.1:7780", http_post=Poster(200, _ok_body()),
                        speech_route=lambda: None, speech_post=speech)
        await t.transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert speech.calls == [] and timeouts == [120.0]
    asyncio.run(run())


def test_cache_and_request_binding_hold_on_the_route(tmp_path: Path) -> None:
    from sessions import VerbError
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        speech, poster = _Speech(), _StubPoster(200, _ok_body())
        t = _subject(store, speech, poster)
        first = await t.transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        again = await t.transcribe_blob(request_id="r2", blob_sha=sha, mime="audio/mp4")
        assert first == again and len(speech.calls) == 1
        other = await _put_blob(store, b"another")
        with pytest.raises(VerbError):
            await t.transcribe_blob(request_id="r1", blob_sha=other, mime="audio/mp4")
    asyncio.run(run())


def test_resolve_speech_route_needs_both_settings_and_a_loopback_origin(monkeypatch) -> None:
    monkeypatch.delenv("PENTACLE_VOICE_MESSAGE_STT_URL", raising=False)
    monkeypatch.delenv("PENTACLE_VOICE_MESSAGE_TOKEN_FILE", raising=False)
    assert resolve_speech_route() is None
    monkeypatch.setenv("PENTACLE_VOICE_MESSAGE_STT_URL", "http://127.0.0.1:7795")
    assert resolve_speech_route() is None
    monkeypatch.setenv("PENTACLE_VOICE_MESSAGE_TOKEN_FILE", "/private/token")
    assert resolve_speech_route() == "http://127.0.0.1:7795"
    for bad in ["https://127.0.0.1:7795", "http://10.0.0.5:7795", "http://machine.example:7795", "http://127.0.0.1:7795/api",
                "http://127.0.0.1"]:
        monkeypatch.setenv("PENTACLE_VOICE_MESSAGE_STT_URL", bad)
        assert resolve_speech_route() is None, bad


def test_speech_post_sends_the_token_and_refuses_redirects_and_bad_tokens(tmp_path, monkeypatch) -> None:
    token = tmp_path / "message.token"
    token.write_text("synthetic-message-secret-" + "y" * 32)
    token.chmod(0o600)
    monkeypatch.setenv("PENTACLE_VOICE_MESSAGE_TOKEN_FILE", str(token))
    monkeypatch.delenv("MIC_AUTH_TOKEN_FILE", raising=False)
    seen = []
    redirect = [False]
    class Host(BaseHTTPRequestHandler):
        def do_POST(self):
            seen.append((self.path, self.headers.get("Authorization"), self.headers.get("Content-Type"),
                         self.rfile.read(int(self.headers["Content-Length"]))))
            if redirect[0]:
                self.send_response(307); self.send_header("Location", "/leak")
            else:
                self.send_response(200)
            self.end_headers(); self.wfile.write(b'{"text":"ok"}')
        def log_message(self, *args): pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Host)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        assert _speech_post(base, data=b"audio", content_type="audio/mp4", timeout=2) == (200, b'{"text":"ok"}')
        assert seen == [(MESSAGE_ROUTE_PATH, "Bearer " + token.read_text(), "audio/mp4", b"audio")]
        redirect[0] = True
        assert _speech_post(base, data=b"audio", content_type="audio/mp4", timeout=2)[0] == 307
        assert all(path != "/leak" for path, *_ in seen)
        token.chmod(0o644)
        with pytest.raises(ConnectionError):
            _speech_post(base, data=b"audio", content_type="audio/mp4", timeout=2)
        assert len(seen) == 2
        token.chmod(0o600)
        with pytest.raises(ConnectionError):
            _speech_post("http://remote.example", data=b"audio", content_type="audio/mp4", timeout=2)
    finally:
        server.shutdown(); server.server_close(); thread.join(2)


def test_the_budget_runs_from_verb_entry(tmp_path: Path) -> None:
    async def run() -> None:
        store = await _store(tmp_path)
        sha = await _put_blob(store, b"m4a-take")
        now = [0.0]
        def route():
            now[0] += 20.0  # time spent before the route attempt (blob read, lock wait)
            return "http://127.0.0.1:7795"
        def stall():
            now[0] += 50.0
        timeouts = []
        class Poster(_StubPoster):
            def __call__(self, url, *, data, content_type, timeout):
                timeouts.append(timeout)
                return super().__call__(url, data=data, content_type=content_type, timeout=timeout)
        t = Transcriber(store, mic_api="http://127.0.0.1:7780", http_post=Poster(200, _ok_body()),
                        speech_route=route, speech_post=_Speech(raise_conn=True, on_call=stall), clock=lambda: now[0])
        await t.transcribe_blob(request_id="r1", blob_sha=sha, mime="audio/mp4")
        assert timeouts == [45.0]
    asyncio.run(run())
