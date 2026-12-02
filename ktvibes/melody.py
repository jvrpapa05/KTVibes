"""karaoke-server (experimental, 2026-12-02): the sung melody of a song, for scoring a singer through their phone's mic.

Read once per song from its separated lead vocal (vocals stem) with pYIN, and kept as melody.json next to the stems:
{"hop": 0.04, "notes": [...]} where each entry is the sung pitch at that moment in tenths of a MIDI note (C4 = 600),
or 0 where nobody sings. About 8 s of CPU for a 4-minute song. The phone compares its singer with it (static/sing.js).

Settings:
  KTVIBES_SCORING=off   No melody, no scoring (the phones hide it).
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

log = logging.getLogger(__name__)

ENABLED = os.environ.get("KTVIBES_SCORING", "on").strip().lower() not in ("off", "0", "no", "false")
FILE = "melody.json"
RATE = 16000
HOP = 0.04          # seconds per entry sent to phones
FRAME_HOP = 320     # pYIN hop: 20 ms at 16 kHz; every second frame is kept
VERSION = 1         # bump to have every song read again


def extract(vocals: Path) -> dict:
    """The melody of a vocals stem (blocking: call it from a thread)."""
    import librosa
    import numpy as np
    y, _ = librosa.load(str(vocals), sr=RATE, mono=True)
    f0, voiced, prob = librosa.pyin(y, fmin=65, fmax=1050, sr=RATE, frame_length=1024, hop_length=FRAME_HOP)
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=FRAME_HOP)[0][: len(f0)]
    # the separated stem still carries faint bleed; only clearly voiced, audible frames count as singing
    loud = rms > max(1e-4, float(np.percentile(rms, 95)) * 0.06)
    keep = voiced & (prob > 0.5) & loud & np.isfinite(f0)
    midi = np.where(keep, 69 + 12 * np.log2(np.where(keep, f0, 440.0) / 440.0), 0.0)
    step = round(HOP * RATE / FRAME_HOP)
    notes = [int(round(m * 10)) if m > 0 else 0 for m in midi[::step]]
    return {"version": VERSION, "hop": HOP, "notes": notes}


def ensure(folder: Path, vocals: Path | None) -> bool:
    """Write folder/melody.json if it's missing or older than the vocals stem. True when the song has one."""
    if not ENABLED or not vocals or not vocals.is_file():
        return False
    path = folder / FILE
    try:
        if path.is_file() and path.stat().st_mtime >= vocals.stat().st_mtime and json.loads(path.read_text()).get("version") == VERSION:
            return True
    except (OSError, ValueError):
        pass
    try:
        data = extract(vocals)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")))
        tmp.replace(path)
        return True
    except Exception:
        log.exception("No melody for %s", folder.name)
        return False
