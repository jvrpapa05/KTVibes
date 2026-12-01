"""karaoke-server: a safety check on every photo before it can reach the TV.

A small image classifier (Falconsai/nsfw_image_detection, a ViT, Apache-2.0) scores each photo as normal or NSFW.
Photos that score at or above LIMIT are refused: only the sender is told, nothing reaches the TV, and the photo is
never kept. It's a backstop: the phone already shows the picked photos and asks before sending.

The check fails closed: if the model can't be loaded, photos are refused rather than shown unchecked.

Fetch the model ahead of time with: uv run python -m ktvibes.photocheck --download

Settings:
  KTVIBES_PHOTO_NSFW=0.5   Refuse photos whose NSFW score is at least this (0-1). "off" turns the check off.
  KTVIBES_MODELS=DIR       Where models live (default ~/.cache/ktvibes/models), shared with separation.
"""

from __future__ import annotations

import io
import logging
import os
import sys
import threading
from pathlib import Path

log = logging.getLogger(__name__)

REPO = "Falconsai/nsfw_image_detection"
REVISION = "96cb0d0342c7afb80cab76ecc58b265fa44da256"  # pinned, so an upstream change can't swap the model under us
FILES = ["config.json", "model.safetensors"]
MODELS_DIR = Path(os.environ.get("KTVIBES_MODELS") or Path.home() / ".cache" / "ktvibes" / "models")
_setting = os.environ.get("KTVIBES_PHOTO_NSFW", "0.5").strip().lower()
ENABLED = _setting not in ("off", "0", "no", "false", "")
LIMIT = float(_setting) if ENABLED and _setting.replace(".", "", 1).isdigit() else 0.5
SIZE = 224  # the model's input; preprocessing matches its ViTImageProcessor (bilinear, mean 0.5, std 0.5)

_model = None
_device = "cpu"
_lock = threading.Lock()


class Unavailable(RuntimeError):
    """The check couldn't run, so the photo isn't shown."""


def download() -> Path:
    from huggingface_hub import snapshot_download
    return Path(snapshot_download(REPO, revision=REVISION, allow_patterns=FILES, cache_dir=MODELS_DIR / "hf"))


def _load():
    global _model, _device
    import torch
    from transformers import ViTForImageClassification
    _device = "cpu"  # small and quick on the CPU (~0.1 s a photo), so it never holds GPU memory
    model = ViTForImageClassification.from_pretrained(download())
    _model = model.to(_device).eval()
    log.info("Photo check ready on %s (refuses NSFW >= %.2f)", _device, LIMIT)


def warm() -> None:
    """Load the model once at start-up, so the first photo of the night isn't slow. Never raises."""
    if not ENABLED:
        return
    try:
        with _lock:
            if _model is None:
                _load()
    except Exception:
        log.exception("Photo check unavailable: photos will be refused until it loads")


def nsfw_score(data: bytes) -> float:
    """The NSFW probability (0-1) of an image. Raises ValueError for an unreadable image, Unavailable if the
    model can't be loaded. Blocking: call it from a thread."""
    from PIL import Image
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except Exception as exc:
        raise ValueError("That photo couldn't be read") from exc
    import numpy as np
    import torch
    pixels = np.asarray(image.convert("RGB").resize((SIZE, SIZE), Image.BILINEAR), dtype=np.float32) / 255.0
    batch = torch.from_numpy((pixels - 0.5) / 0.5).permute(2, 0, 1).unsqueeze(0)
    with _lock:
        if _model is None:
            try:
                _load()
            except Exception as exc:
                log.exception("Photo check unavailable")
                raise Unavailable("Photos are paused: the safety check isn't working") from exc
        with torch.inference_mode():
            logits = _model(pixel_values=batch.to(_device)).logits
    nsfw = _model.config.label2id.get("nsfw", 1)
    return float(torch.softmax(logits.float(), dim=-1)[0, int(nsfw)])


def allowed(data: bytes) -> tuple[bool, float | None]:
    """(may it go on the TV, its score). With the check off, everything is allowed and the score is None."""
    if not ENABLED:
        return True, None
    score = nsfw_score(data)
    return score < LIMIT, score


if __name__ == "__main__":
    if sys.argv[1:2] == ["--download"]:
        print(download())
        raise SystemExit
    logging.basicConfig(level=logging.INFO)
    for name in sys.argv[1:]:
        print(f"{nsfw_score(Path(name).read_bytes()):.4f}  {name}")
