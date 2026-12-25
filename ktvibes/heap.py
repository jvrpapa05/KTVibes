"""karaoke-server: keep freed memory from piling up (the server was OOM-killed at the parties of 2026-11-29 and 2026-12-24).

Preparing a song loads Whisper (1.6 GB) and frees it again, on whichever worker thread is free. glibc gives each thread
its own heap ("arena") and, once a big block has been freed, serves the next ones from that heap, where they stay after
being freed: about 3.2 GB more for every thread that had loaded it once (measured 2026-12-25: 5.4 GB after two loads,
killed at the third with an 8 GB cap; with these settings about 1 GB after six, and no slower). So big blocks always
come straight from the system and go back to it when freed, and the threads share two heaps.
"""
import ctypes
import sys

M_TRIM_THRESHOLD, M_MMAP_THRESHOLD, M_ARENA_MAX = -1, -3, -8  # malloc.h
BIG = 1 << 20

def limit() -> bool:
    """Call before any thread starts. False where the C library isn't glibc (nothing changes there)."""
    if not sys.platform.startswith("linux"):
        return False
    try:
        libc = ctypes.CDLL("libc.so.6")
        return all([libc.mallopt(M_MMAP_THRESHOLD, BIG), libc.mallopt(M_TRIM_THRESHOLD, BIG), libc.mallopt(M_ARENA_MAX, 2)])
    except (OSError, AttributeError):
        return False
