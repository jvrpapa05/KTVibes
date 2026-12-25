"""karaoke-server (user, 2026-12-25): "it makes no sense to stream a video that is stationary".

Many uploads labelled "official" are one unmoving picture (an album cover) for the whole song. Such a song gets scenery
on the TV, like an audio upload. The video is sampled at SAMPLES spots; it is still when (nearly) every sample shows the
same picture as the one before. Measured on the 307 cached videos: 73 are still, with no changed pixel at all; the
closest others are lyric videos on a fixed background, whose words change between at least 18% of the samples. Moving
videos stop the check after a few samples, so only still ones are read to the end.
"""
import logging
import subprocess
from pathlib import Path

SAMPLES = 24
SIZE = (96, 54)
LEVEL = 14  # grey levels (of 255) a pixel must move to count: compression noise stays below
CHANGED = 0.005  # share of the picture that must change for two samples to differ
MOVES = 2  # this many changes are still a still picture (an intro logo, a fade-out)

def frame(path: Path, at: float):
    """The key frame at `at` seconds, small and grey; None if it can't be read."""
    import numpy as np
    width, height = SIZE
    run = subprocess.run(["ffmpeg", "-v", "error", "-threads", "1", "-skip_frame", "nokey", "-ss", f"{at:.2f}", "-i", str(path),
                          "-frames:v", "1", "-an", "-vf", f"scale={width}:{height}:flags=area,format=gray", "-f", "rawvideo", "-"],
                         capture_output=True, timeout=30)
    return np.frombuffer(run.stdout, np.uint8).astype(np.int16) if len(run.stdout) == width * height else None

def is_still(path: Path, duration: float) -> bool | None:
    """Whether the video is one unmoving picture; None when it can't be told."""
    before, seen, moves = None, 0, 0
    for index in range(SAMPLES):
        now = frame(path, duration * (0.04 + 0.92 * index / (SAMPLES - 1)))
        if now is None:
            continue
        seen += 1
        if before is not None and (abs(now - before) > LEVEL).mean() > CHANGED:
            moves += 1
            if moves > MOVES:
                return False
        before = now
    return True if seen >= SAMPLES * 2 / 3 else None

def check(path: Path, duration: float, known=None) -> list | None:
    """[the file's time stamp, still?], kept in meta.json so each video is checked once; never raises."""
    try:
        stamp = path.stat().st_mtime
        if isinstance(known, list) and len(known) == 2 and known[0] == stamp:
            return known
        still = is_still(path, duration)
        return None if still is None else [stamp, still]
    except (OSError, ValueError, subprocess.SubprocessError):
        logging.getLogger("uvicorn.error").warning("Still-picture check failed for %s", path, exc_info=True)
        return None
