"""Separated tracks on disk: Ogg Opus at about 160 kbit/s, about 4 MB per stem for a 3-minute song.

Older versions stored float WAV, then 24-bit FLAC (about 70 MB a song); both convert on the
next play. Demucs stems can peak above full scale, so both stems are scaled down together and
meta.json keeps the gain that restores the level.
"""
import re
import subprocess
from pathlib import Path
import numpy as np
import soundfile as sf

NAMES = ("vocals", "no_vocals")
HEADROOM = 0.99
RATE = 48000  # the only rate Opus encodes
QUALITY = 0.7  # libsndfile compression level: 0.7 is about 160 kbit/s stereo
OLD = ("flac", "wav")

def path(folder: Path, name: str) -> Path | None:
    """The stem file to play or read: Opus, or an older format not yet converted; None if missing."""
    for ext in ("opus", *OLD):
        if (candidate := folder / f"{name}.{ext}").is_file():
            return candidate
    return None

def ready(folder: Path) -> bool:
    return all((folder / f"{name}.opus").is_file() for name in NAMES)

def prepared(folder: Path) -> bool:
    """Stems exist in any format (older ones convert when the song is next queued)."""
    return all(path(folder, name) for name in NAMES)

def resample(data, rate: int):
    if rate == RATE:
        return data
    import torch
    import torchaudio.functional as F
    return F.resample(torch.from_numpy(np.ascontiguousarray(data.T)), rate, RATE).T.numpy()

def write(folder: Path, vocals, instrumental, rate: int) -> float:
    """Save (frames, channels) float stems; returns the playback gain that undoes the scaling."""
    peak = max(float(np.abs(vocals).max(initial=0)), float(np.abs(instrumental).max(initial=0)))
    scale = min(1.0, HEADROOM / peak) if peak else 1.0
    for name, data in zip(NAMES, (vocals, instrumental)):
        temporary = folder / f"{name}.tmp.opus"
        sf.write(temporary, resample(data * scale, rate), RATE, format="OGG", subtype="OPUS", compression_level=QUALITY)
        temporary.replace(folder / f"{name}.opus")
    return 1 / scale

def migrate(folder: Path, gain: float | None) -> float | None:
    """Convert stems from older versions; returns the new gain, or None when there are none to convert.

    FLAC stems were already scaled by `gain`, so their level is restored before rescaling.
    """
    for ext in OLD:
        old = [folder / f"{name}.{ext}" for name in NAMES]
        if all(p.is_file() for p in old):
            (vocals, rate), (instrumental, _) = (sf.read(p, dtype="float32") for p in old)
            level = (gain or 1.0) if ext == "flac" else 1.0
            new_gain = write(folder, vocals * level, instrumental * level, rate)
            for p in old:
                p.unlink()
            return new_gain
    return None

SILENCE_DB = -45  # quieter than this, in 50 ms windows, counts as the dead air after a track's music
WINDOW = 0.05

def music_end(stem: Path) -> float:
    """Seconds into the stem where its music stops: the start of any silence that runs to the end."""
    data, rate = sf.read(stem, dtype="float32", always_2d=True)
    mono = data.mean(axis=1)
    size = max(1, int(rate * WINDOW))
    count = len(mono) // size
    if not count:
        return len(mono) / rate
    windows = mono[:count * size].reshape(count, size)
    loud = np.flatnonzero(np.sqrt((windows ** 2).mean(axis=1)) > 10 ** (SILENCE_DB / 20))
    return len(mono) / rate if not len(loud) or loud[-1] == count - 1 else (loud[-1] + 1) * WINDOW

def song_end(folder: Path) -> float | None:
    """Where the song stops: the later of its stems' music ends, so a last line sung alone is kept. None if a stem can't be read."""
    try:
        return max(music_end(stem) for name in NAMES if (stem := path(folder, name)))
    except Exception:
        return None

# karaoke-server (user, 2026-12-25: changing the volume for every song is "very tedious"): every song plays equally loud.
# Only the TV's volume changes; the files stay as they are.
LOUDNESS = -16.0  # LUFS, with guide vocals at their default 50%; low enough that most quiet songs reach it undistorted
PEAK = -1.0  # dBTP a raised song may reach with the guide vocals at 100%
MOST = 12.0  # dB a song is raised at most

def loudness(folder: Path) -> list[float] | None:
    """[LUFS with 50% guide vocals, true peak in dB with 100%] of the stems as stored. None if it can't be measured."""
    mix = "[0]asplit[m1][m2];[1]asplit[v1][v2];[v1]volume=0.5[h];[m1][h]amix=2:normalize=0,ebur128[a];[m2][v2]amix=2:normalize=0,ebur128=peak=true[b]"
    try:
        out = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", str(path(folder, "no_vocals")), "-i", str(path(folder, "vocals")),
                              "-filter_complex", mix, "-map", "[a]", "-f", "null", "-", "-map", "[b]", "-f", "null", "-"],
                             capture_output=True, text=True, check=True, timeout=120).stderr
        parts = out.split("Summary:")[1:]  # one per measurement; only the second one has a peak
        half = next(p for p in parts if "Peak:" not in p)
        full = next(p for p in parts if "Peak:" in p)
        found = [float(re.search(r"I:\s+(-?[\d.]+) LUFS", half)[1]), float(re.search(r"Peak:\s+(-?[\d.]+) dBFS", full)[1])]
        return found if found[0] > -60 else None  # (almost) silent: nothing to level
    except Exception:
        return None

def level(measured: list[float]) -> float:
    """The playback gain that brings a song to LOUDNESS, without pushing its peaks past PEAK."""
    lufs, peak = measured
    up = LOUDNESS - lufs
    if up > 0:
        up = max(0.0, min(up, PEAK - peak, MOST))
    return 10 ** (up / 20)
