"""Synthetic local TTS check. No microphone, network provider or task dispatch."""
import argparse
import asyncio
import json
from pathlib import Path
import uuid
import wave
import time
from engine import ResidentEngine


async def check(args):
    engine = ResidentEngine(args.assets, args.device)
    try:
        await engine.start()
        if args.interrupt:
            stream = engine.stream(str(uuid.uuid4()), "This synthetic conversation tests interruption. " * 12)
            try:
                await anext(stream)
                started = time.monotonic()
                engine.cancel()
                async for _ in stream:
                    raise RuntimeError("audio was yielded after cancellation")
                if not engine.ready:
                    raise RuntimeError("model did not recover from cooperative cancellation")
                engine.info["cancel_ms"] = round((time.monotonic() - started) * 1000)
            finally:
                await stream.aclose()
        if args.output:
            audio = bytearray()
            async for chunk in engine.stream(str(uuid.uuid4()), "Pentacle microphone test, one two three. No task has been submitted."):
                audio.extend(chunk)
            with wave.open(str(args.output), "wb") as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(24000)
                output.writeframes(audio)
        print(json.dumps({"ready": engine.ready, **engine.info}, indent=2))
    finally:
        await engine.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets", required=True, type=Path)
    parser.add_argument("--device", choices=["auto", "cpu", "mps", "cuda"], default="auto")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--interrupt", action="store_true", help="Also check real cooperative cancellation without a microphone")
    asyncio.run(check(parser.parse_args()))
