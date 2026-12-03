"""Explicit, pinned download step. The running worker never downloads models."""
import argparse
import hashlib
import json
from pathlib import Path
import urllib.request
from huggingface_hub import snapshot_download
from engine import MODEL_ID, MODEL_REVISION, SOURCE_REVISION, VOICE_SHA256

TOKENIZER_REVISION = "060db6499f32faf8b98477b0a26969ef7d8b9987"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--assets", required=True, type=Path)
    parser.add_argument("--download", action="store_true", help="Explicitly permit pinned model/tokenizer/voice downloads")
    args = parser.parse_args()
    if not args.download or not args.assets.is_absolute():
        parser.error("--download and an absolute --assets directory are required")
    if args.assets.exists() and any(args.assets.iterdir()):
        parser.error("use a new empty assets directory; existing assets are never overwritten")
    args.assets.mkdir(mode=0o700, parents=True, exist_ok=True)
    snapshot_download(MODEL_ID, revision=MODEL_REVISION, local_dir=args.assets / "model",
                      allow_patterns=["*.json", "*.safetensors"])
    snapshot_download("Qwen/Qwen2.5-0.5B", revision=TOKENIZER_REVISION,
                      local_dir=args.assets / "tokenizer",
                      allow_patterns=["*.json", "merges.txt", "vocab.json"])
    url = f"https://raw.githubusercontent.com/microsoft/VibeVoice/{SOURCE_REVISION}/demo/voices/streaming_model/en-Carter_man.pt"
    with urllib.request.urlopen(url, timeout=30) as response:
        voice = response.read(8 * 1024 * 1024)
    if hashlib.sha256(voice).hexdigest() != VOICE_SHA256:
        raise RuntimeError("official voice digest mismatch")
    (args.assets / "voice.pt").write_bytes(voice)
    manifest = {"model": MODEL_ID, "model_revision": MODEL_REVISION,
                "source_revision": SOURCE_REVISION, "tokenizer_revision": TOKENIZER_REVISION,
                "voice_sha256": VOICE_SHA256}
    (args.assets / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print("Pinned speech assets prepared. No microphone or conversation was started.")


if __name__ == "__main__":
    main()
