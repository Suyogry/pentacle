"""Owned, resident inference process. No network/downloads during service startup."""
import asyncio
import copy
from collections import OrderedDict
import hashlib
import multiprocessing as mp
import os
from pathlib import Path
from queue import Empty, Full
import time

SOURCE_REVISION = "16fb2cb1217c9934a886e1948ffb06120caa2df5"
MODEL_REVISION = "6bce5f06044837fe6d2c5d7a71a84f0416bd57e4"
VOICE_SHA256 = "a7bfdf1cd4939c22469bcfc6f427ae9c4467b3df46c2c14303a39c294cfc6897"
MODEL_ID = "microsoft/VibeVoice-Realtime-0.5B"
RATE = 24000
MAX_AUDIO = RATE * 2 * 40


def safe_cache_output(last_hidden_state=None, past_key_values=None, hidden_states=None, attentions=None):
    # Older vendor caches pickle ModelOutput with SETITEMS. Current PyTorch's
    # restricted loader permits that operation on a plain OrderedDict. Construct
    # only that inert container here, then validate/rebuild the known output type.
    return OrderedDict(last_hidden_state=last_hidden_state, past_key_values=past_key_values,
                       hidden_states=hidden_states, attentions=attentions)


class SpeechFailure(Exception):
    pass


def choose_device(requested, torch):
    available = {"cpu": True, "cuda": torch.cuda.is_available(),
                 "mps": bool(getattr(torch.backends, "mps", None) and torch.backends.mps.is_available())}
    if requested == "auto":
        return next(d for d in ("cuda", "mps", "cpu") if available[d])
    if requested not in available or not available[requested]:
        raise SpeechFailure("speech_device_unavailable")
    return requested


class BoundedStreamer:
    """Vendor-compatible sink without its unbounded internal queues."""
    def __init__(self, output, cancelled, identity):
        self.output, self.cancelled, self.identity = output, cancelled, identity
        self.total = 0

    def put(self, chunks, indices):
        import numpy as np
        if self.cancelled.is_set():
            raise SpeechFailure("speech_cancelled")
        for i, index in enumerate(indices):
            if int(index) != 0:
                raise SpeechFailure("speech_batch_invalid")
            values = chunks[i].detach().float().cpu().numpy().reshape(-1)
            if not np.isfinite(values).all():
                raise SpeechFailure("speech_audio_invalid")
            pcm = (np.clip(values, -1, 1) * 32767).astype("<i2").tobytes()
            self.total += len(pcm)
            if self.total > MAX_AUDIO:
                raise SpeechFailure("speech_audio_limit")
            # Each IPC/audio message is <=100ms; full queue fails instead of growing.
            for start in range(0, len(pcm), 4800):
                deadline = time.monotonic() + 2
                while True:
                    if self.cancelled.is_set():
                        raise SpeechFailure("speech_cancelled")
                    try:
                        self.output.put(("audio", self.identity, pcm[start:start + 4800]), timeout=.05)
                        break
                    except Full:
                        if time.monotonic() >= deadline:
                            raise SpeechFailure("speech_consumer_stalled") from None

    def end(self, sample_indices=None):
        # generate() can call end several times; the child owns one final receipt.
        pass


def inference_child(settings, commands, output, cancelled):
    try:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ.setdefault("TQDM_DISABLE", "1")
        import torch
        from transformers.cache_utils import DynamicCache
        from transformers.modeling_outputs import BaseModelOutputWithPast
        from vibevoice.modular.modeling_vibevoice_streaming_inference import VibeVoiceStreamingForConditionalGenerationInference
        from vibevoice.modular.modular_vibevoice_text_tokenizer import VibeVoiceTextTokenizerFast
        from vibevoice.processor.vibevoice_streaming_processor import VibeVoiceStreamingProcessor

        root = Path(settings["assets"])
        import json
        from importlib.metadata import distribution
        source = json.loads(distribution("vibevoice").read_text("direct_url.json") or "{}")
        if source.get("vcs_info", {}).get("commit_id") != SOURCE_REVISION:
            raise SpeechFailure("speech_source_revision_invalid")
        manifest = json.loads((root / "manifest.json").read_text())
        if manifest.get("model_revision") != MODEL_REVISION or manifest.get("source_revision") != SOURCE_REVISION:
            raise SpeechFailure("speech_assets_revision_invalid")
        voice = root / "voice.pt"
        if hashlib.sha256(voice.read_bytes()).hexdigest() != VOICE_SHA256:
            raise SpeechFailure("speech_voice_integrity")
        device = choose_device(settings["device"], torch)
        dtype = torch.bfloat16 if device == "cuda" and torch.cuda.is_bf16_supported() else torch.float32
        tokenizer = VibeVoiceTextTokenizerFast.from_pretrained(str(root / "tokenizer"), local_files_only=True)
        processor = VibeVoiceStreamingProcessor(tokenizer=tokenizer)
        model = VibeVoiceStreamingForConditionalGenerationInference.from_pretrained(
            str(root / "model"), local_files_only=True, torch_dtype=dtype,
            attn_implementation="sdpa", device_map=None).to(device).eval()
        model.set_ddpm_inference_steps(num_steps=5)
        with torch.serialization.safe_globals([(safe_cache_output, "transformers.modeling_outputs.BaseModelOutputWithPast"), DynamicCache]):
            raw_prompt = torch.load(voice, map_location=device, weights_only=True)
        if set(raw_prompt) != {"lm", "tts_lm", "neg_lm", "neg_tts_lm"}:
            raise SpeechFailure("speech_voice_cache_invalid")
        prompt = {}
        for key, value in raw_prompt.items():
            if type(value) is not OrderedDict or set(value) != {"last_hidden_state", "past_key_values", "hidden_states", "attentions"}:
                raise SpeechFailure("speech_voice_cache_invalid")
            prompt[key] = BaseModelOutputWithPast(**value)
        output.put(("loaded", None, {"device": device, "model": MODEL_ID}), timeout=1)
        while True:
            command = commands.get()
            if command is None:
                break
            identity, text = command
            try:
                inputs = processor.process_input_with_cached_prompt(text=text, cached_prompt=prompt,
                    padding=True, return_tensors="pt", return_attention_mask=True)
                inputs = {k: v.to(device) if torch.is_tensor(v) else v for k, v in inputs.items()}
                streamer = BoundedStreamer(output, cancelled, identity)
                with torch.inference_mode():
                    model.generate(**inputs, tokenizer=tokenizer, cfg_scale=1.5,
                        generation_config={"do_sample": False}, max_new_tokens=400,
                        audio_streamer=streamer, stop_check_fn=cancelled.is_set,
                        all_prefilled_outputs=copy.deepcopy(prompt), verbose=False, return_speech=False)
                output.put(("cancelled" if cancelled.is_set() else "finished", identity, None), timeout=.1)
            except Exception:
                # Do not serialize third-party exceptions, paths or utterance text.
                output.put(("cancelled" if cancelled.is_set() else "failed", identity, None), timeout=.1)
    except Exception:
        try:
            output.put(("failed", None, None), timeout=.1)
        except Full:
            pass


class ResidentEngine:
    def __init__(self, assets, device="auto"):
        self.settings = {"assets": str(assets), "device": device}
        self.context = mp.get_context("spawn")
        self.commands = self.context.Queue(maxsize=1)
        self.output = self.context.Queue(maxsize=10)  # <=1 second, plus track's <=1 second
        self.cancelled = self.context.Event()
        self.process = None
        self.active = None
        self.cancel_at = None
        self.ready = False
        self.info = {"model": MODEL_ID, "device": None, "reason": "speech_loading"}

    async def start(self):
        self.process = self.context.Process(target=inference_child,
            args=(self.settings, self.commands, self.output, self.cancelled), daemon=True)
        self.process.start()
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            try:
                kind, _, info = self.output.get_nowait()
                if kind != "loaded":
                    raise SpeechFailure("speech_load_failed")
                self.info.update(info)
                break
            except Empty:
                if not self.process.is_alive():
                    raise SpeechFailure("speech_load_failed")
                await asyncio.sleep(.02)
        else:
            raise SpeechFailure("speech_load_timeout")
        self.ready = True
        started = time.monotonic()
        first = None
        size = 0
        async for audio in self.stream("warmup", "Pentacle is ready to speak."):
            first = first or time.monotonic()
            size += len(audio)
        self.info.update(warmup_first_chunk_ms=round((first - started) * 1000),
                         warmup_real_time_factor=round((time.monotonic() - started) / (size / RATE / 2), 3))
        started, first, size = time.monotonic(), None, 0
        async for audio in self.stream("readiness", "Pentacle is ready to speak."):
            first = first or time.monotonic()
            size += len(audio)
        factor = (time.monotonic() - started) / (size / RATE / 2)
        self.info.update(reason=None, first_chunk_ms=round((first - started) * 1000),
                         real_time_factor=round(factor, 3), performance_warning=factor > 1)

    async def stream(self, identity, text):
        if not self.ready or self.active is not None:
            raise SpeechFailure("speech_busy" if self.active else "speech_unready")
        if not isinstance(text, str) or not text.strip() or len(text) > 1600:
            raise SpeechFailure("speech_text_invalid")
        self.active = identity
        self.cancel_at = None
        self.cancelled.clear()
        self.commands.put_nowait((identity, text))
        deadline = time.monotonic() + 45
        finished = False
        produced = False
        try:
            while time.monotonic() < deadline:
                if self.cancel_at is not None and time.monotonic() - self.cancel_at >= 2:
                    raise SpeechFailure("speech_cancel_timeout")
                try:
                    kind, which, data = self.output.get_nowait()
                except Empty:
                    if not self.process.is_alive():
                        raise SpeechFailure("speech_process_lost")
                    await asyncio.sleep(.005)
                    continue
                if which != identity:
                    raise SpeechFailure("speech_identity_mismatch")
                if kind == "audio":
                    if not self.cancelled.is_set():
                        produced = True
                        yield data
                elif kind in ("finished", "cancelled"):
                    finished = True
                    if kind == "finished" and not produced:
                        raise SpeechFailure("speech_empty")
                    return
                else:
                    raise SpeechFailure("speech_generation_failed")
            raise SpeechFailure("speech_generation_timeout")
        finally:
            self.cancelled.set()
            if not finished:
                # A stalled producer never keeps an owned model alive indefinitely.
                stop = self.cancel_at + 2 if self.cancel_at is not None else time.monotonic() + 2
                while self.process.is_alive() and time.monotonic() < stop:
                    try:
                        kind, which, _ = self.output.get_nowait()
                        if which == identity and kind in ("finished", "cancelled", "failed"):
                            finished = True
                            break
                    except Empty:
                        await asyncio.sleep(.01)
                if not finished:
                    self.ready = False
                    self.info["reason"] = "speech_restart_required"
                    self.process.terminate()
            self.active = None

    def cancel(self):
        if self.cancel_at is None:
            self.cancel_at = time.monotonic()
        self.cancelled.set()

    async def close(self):
        self.ready = False
        self.cancelled.set()
        if self.process:
            if self.active is None and self.process.is_alive():
                try:
                    self.commands.put_nowait(None)
                except Full:
                    pass
            await asyncio.to_thread(self.process.join, 2)
            if self.process.is_alive():
                self.process.terminate()
                await asyncio.to_thread(self.process.join, 2)
        self.commands.close()
        self.output.close()
