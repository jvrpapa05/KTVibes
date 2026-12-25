"""karaoke-server: a safety check on every photo before it can reach the TV.

An image classifier (Freepik/nsfw_image_detector: EVA02, MIT) grades each photo neutral / low / medium / high.
"low" is suggestive: sensual or enticing poses, lingerie, revealing outfits; "medium" and "high" are more explicit.
The party TV takes neutral photos only (user, 2026-12-01: "Are enticing and sensual photos allowed? It SHOULD NOT"):
a photo whose chance of being "low" or worse is at least LIMIT is refused. Only the sender is told, nothing reaches the
TV, and the photo is never kept. It's a backstop: the phone already shows the picked photos and asks before sending.
(1.41.0 used Falconsai/nsfw_image_detection, a yes/no model that let most suggestive photos through: Freepik's own
benchmark has it catching 31% of "low" images against 98% for this one.)

The check fails closed: if the model can't be loaded, photos are refused rather than shown unchecked.

Fetch the model ahead of time with: uv run python -m ktvibes.photocheck --download

Settings:
  KTVIBES_PHOTO_NSFW=0.5     Refuse photos whose chance of being LEVEL or worse is at least this (0-1). "off": no check.
  KTVIBES_PHOTO_LEVEL=low    The least level refused: low (suggestive), medium or high.
  KTVIBES_MODELS=DIR         Where models live (default ~/.cache/ktvibes/models), shared with separation.
"""

from __future__ import annotations

import io
import logging
import os
import sys
import threading
from pathlib import Path

log = logging.getLogger(__name__)

REPO = "Freepik/nsfw_image_detector"
REVISION = "15b85477e4fd2000db76ae9aae0f89a72f95e2e3"  # pinned, so an upstream change can't swap the model under us
FILES = ["config.json", "model.safetensors"]
LEVELS = ("neutral", "low", "medium", "high")
MODELS_DIR = Path(os.environ.get("KTVIBES_MODELS") or Path.home() / ".cache" / "ktvibes" / "models")
_setting = os.environ.get("KTVIBES_PHOTO_NSFW", "0.5").strip().lower()
ENABLED = _setting not in ("off", "0", "no", "false", "")
LIMIT = float(_setting) if ENABLED and _setting.replace(".", "", 1).isdigit() else 0.5
LEVEL = os.environ.get("KTVIBES_PHOTO_LEVEL", "low").strip().lower()
if LEVEL not in LEVELS[1:]:
    LEVEL = "low"

_model = None
_transform = None
_device = "cpu"
_lock = threading.Lock()


class Unavailable(RuntimeError):
    """The check couldn't run, so the photo isn't shown."""


def download() -> Path:
    from huggingface_hub import snapshot_download
    return Path(snapshot_download(REPO, revision=REVISION, allow_patterns=FILES, cache_dir=MODELS_DIR / "hf"))


def _load():
    global _model, _transform, _device
    import torch
    from timm.data import resolve_data_config
    from timm.data.transforms_factory import create_transform
    from timm.models import get_pretrained_cfg
    from transformers import AutoModelForImageClassification
    _device = "cpu"  # ~0.3 s a photo on the CPU, so it never holds GPU memory (which the idle restart frees)
    # dtype: the weights are stored in bfloat16, and transformers would make that the whole process's default while it
    # loads: an aligner created in those seconds came out in bfloat16 and failed for every song until the next restart
    # (party of 2026-12-24). So it is loaded in float32, then converted to the precision it was made for.
    _model = AutoModelForImageClassification.from_pretrained(download(), dtype=torch.float32).to(_device, torch.bfloat16).eval()
    # the model card's preprocessing: EVA02's own (448 px, bicubic, CLIP mean/std)
    _transform = create_transform(**resolve_data_config(get_pretrained_cfg("eva02_base_patch14_448.mim_in22k_ft_in22k_in1k").__dict__))
    log.info("Photo check ready on %s (refuses %s or worse at >= %.2f)", _device, LEVEL, LIMIT)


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


def levels(data: bytes) -> dict[str, float]:
    """The chance (0-1) that an image is at each level or worse: {"neutral": P(neutral), "low": P(low or worse),
    "medium": P(medium or high), "high": P(high)}, as in the model card. Raises ValueError for an unreadable image,
    Unavailable if the model can't be loaded. Blocking: call it from a thread."""
    from PIL import Image
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
        image = image.convert("RGB")
    except Exception as exc:
        raise ValueError("That photo couldn't be read") from exc
    import torch
    with _lock:
        if _model is None:
            try:
                _load()
            except Exception as exc:
                log.exception("Photo check unavailable")
                raise Unavailable("Photos are paused: the safety check isn't working") from exc
        with torch.inference_mode():
            probs = torch.softmax(_model(_transform(image).unsqueeze(0).to(_device)).logits.float(), dim=-1)[0].tolist()
    out = {"neutral": probs[0]}
    for index in range(1, len(LEVELS)):
        out[LEVELS[index]] = sum(probs[index:])
    return out


def nsfw_score(data: bytes) -> float:
    """The chance that an image is LEVEL or worse (0-1)."""
    return levels(data)[LEVEL]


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
        scores = levels(Path(name).read_bytes())
        print("  ".join(f"{k} {v:.3f}" for k, v in scores.items()), " ", name)
