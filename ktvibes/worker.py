import asyncio
import hashlib
import json
import logging
import os
import shutil
import sys
import time
from pathlib import Path
import soundfile as sf
from . import align, guides, heard, onscreen, songbook, spotify, stems, still, youtube, lyrics, metrics, voices

log = logging.getLogger(__name__)
TIMING_VERSION = 13  # bump when alignment or guide output changes, so cached timing is rebuilt (11: align.song_shift; 12: heard.check)
LYRICS_RECHECK = 7 * 86400  # a song LRCLIB had no lyrics for is looked up again after this long
STARTED = time.time()  # energy-only timing (aligner failed) cached before this run is retried once

# karaoke-server: the remote shows one 0-100% ring per song. Separating and syncing report no progress of their
# own, so each gets a start time and an expected length (seconds per second of song, learned from real runs;
# the defaults are what this CPU measured), and the remote fills the ring as time passes.
STEP_RATE = {"separating": 0.36, "syncing": 0.17}

def expect_step(item, step, duration):
    item["since"] = time.time()
    item["expect"] = round(max(3.0, STEP_RATE[step] * float(duration or 210)), 1)

def learn_step(step, seconds, duration):
    if duration and seconds and seconds > 0:
        STEP_RATE[step] = round(0.6 * STEP_RATE[step] + 0.4 * seconds / float(duration), 4)

def separate(source, destination):
    """Returns (seconds, gain, model name)."""
    # Keep model imports off the server startup path.
    from . import separate as separation
    seconds, gain = separation.separate(source, destination)
    return seconds, gain, separation.MODEL

def reporter(state, item, step):
    """Progress callback for worker threads: while `step` is the one on show, record the fraction; broadcast at most twice a second."""
    loop, last = asyncio.get_running_loop(), [0.0]
    def report(fraction):
        def apply():
            if item.get("step") != step:
                return
            item["progress"] = fraction
            if loop.time() - last[0] >= 0.5:
                last[0] = loop.time()
                asyncio.ensure_future(state.broadcast())
        loop.call_soon_threadsafe(apply)
    return report

def missing_tools() -> list[str]:
    """External programs KTVibes needs on PATH: ffmpeg/ffprobe for media, Node.js for YouTube extraction."""
    import shutil
    return [name for name, exe in (("ffmpeg", "ffmpeg"), ("ffprobe", "ffprobe"), ("Node.js", "node")) if not shutil.which(exe)]

def save_meta(folder: Path, meta: dict):
    temporary = folder / "meta.tmp"
    temporary.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(folder / "meta.json")

def fetch_video(video_id, folder, progress):
    """Runs alongside the audio work; a missing video only means the stage background."""
    try:
        youtube.download_video(video_id, folder, progress)
    except Exception:
        log.exception("Video unavailable for %s", video_id)
        return "Video unavailable; using the stage background."

# karaoke-server: lyrics whose recording is as long as this video (within MATCHED_LENGTH s) are already in place, so
# timing may only nudge them by that much. Unlimited, it moved a perfectly matched Elvis song 47 s late (onto a
# repeat of the melody); a big shift is only for videos that really are longer (a story intro).
MATCHED_LENGTH = 5.0

def section_timing(folder, vocals, samples, rate, energy, lines, said):
    """karaoke-server (user, 2026-12-25: "sometimes the lyrics is too fast, sometimes too slow on the same song"): lines and
    sections that are early or late go where Whisper heard them (heard.moved), and the aligner places their words there.
    Kept only when more lines are then on time and no fewer agree with what is sung. Returns (lines, check)."""
    try:
        words = heard.transcript(vocals, lines)
        new = heard.moved(lines, words) if words else None
        if new is None:
            return lines, said
        align.align(new, samples, rate)
        lyrics.time_units(new, energy)
        before, after = heard.on_time(lines, words), heard.on_time(new, words)
        agree = heard.agreement(new, words)
        if after[0] > before[0] and (agree["agree"] or 0) >= (heard.agreement(lines, words)["agree"] or 0) - 0.02:
            log.info("Lyric sections for %s moved to where they are heard: %d of %d lines on time, now %d of %d", folder.name, *before, *after)
            return new, {**said, **agree, "sections": [before[0], after[0]]}
    except Exception:
        log.exception("Section timing unavailable for %s", folder.name)
    return lines, said

def timed_lyrics(folder: Path, raw: str, samples_path: Path, lines: list[dict], lyric_duration: float | None = None, free: bool = False) -> list[dict]:
    """Word timing and guides for these lyrics, reused from timed.json when the LRC text is unchanged.
    karaoke-server: `free` times them without trusting their stamps (align.free_stamps); it raises if that can't be done."""
    key = f"{TIMING_VERSION}:{hashlib.sha256(raw.encode()).hexdigest()}"
    try:
        cached = json.loads((folder / "timed.json").read_text(encoding="utf-8"))
        # Energy-only timing (the aligner failed) is retried once per run, not on every play.
        if not free and cached.get("key") == key and (cached.get("aligned", True) or (folder / "timed.json").stat().st_mtime >= STARTED):
            return cached["lines"]
    except (OSError, ValueError, KeyError):
        pass
    samples, rate = sf.read(samples_path, dtype="float32")
    energy = lyrics.envelope(samples, rate)
    matched = bool(lyric_duration) and abs(len(samples) / rate - lyric_duration) <= MATCHED_LENGTH
    if free:
        last = 0.0
        stamps = align.free_stamps(lines, samples, rate)
        for index, line in enumerate(lines):  # lines keep their order; one without letters stays with the line before it
            line["t"] = last = max(last, round(max(0.0, stamps[index] - 0.2), 2) if index in stamps else last)
        log.info("Lyrics for %s timed without their stamps", folder.name)
    elif shift := (lyrics.find_shift(lines, energy, limit=MATCHED_LENGTH, far=False) if matched else lyrics.find_shift(lines, energy)):
        log.info("Lyrics for %s shifted %+.2fs to match the vocals", folder.name, shift)
        lyrics.shift_lines(lines, shift)
    if not free and any(moved := lyrics.shift_sections(lines, energy)):
        log.info("Lyric sections for %s moved %s to match the vocals", folder.name, moved)
    aligned = True
    try:
        # karaoke-server: a whole-song shift the vocal energy missed, found by the aligner itself (align.song_shift)
        if not free and (shift := align.song_shift(lines, samples, rate)):
            log.info("Lyrics for %s shifted %+.2fs: the words are sung there", folder.name, shift)
            lyrics.shift_lines(lines, shift)
        # Forced alignment on the vocals; lines it cannot place keep the energy estimate.
        align.align(lines, samples, rate)
    except Exception:
        log.exception("Forced alignment unavailable for %s", folder.name)
        aligned = False
    lyrics.time_units(lines, energy)
    # karaoke-server: are these the words that are sung? (heard.py; None: nothing to judge)
    said = heard.check(samples_path, lines)
    if heard.failed(said):
        log.info("Lyrics for %s are not what is sung: %s", folder.name, said)
    elif said and aligned:
        lines, said = section_timing(folder, samples_path, samples, rate, energy, lines, said)
    words = heard.transcript(samples_path, lines) if said else None
    on = heard.on_time(lines, words) if words else None  # the last word on every song: lines on time, lines heard
    lines = lyrics.add_jyutping(guides.add_hangul(lyrics.add_korean_romanization(lyrics.add_pinyin(lyrics.add_romaji(lines)))))
    temporary = folder / "timed.tmp"
    # karaoke-server: how far the first line is from the singer's first phrase; search only offers library songs
    # whose lyrics line up (see main.lines_up)
    entry = lyrics.entry_error(samples, rate, lines)
    gaps = lyrics.uncovered(samples, rate, lines, len(samples) / rate)  # karaoke-server: sung parts with no lyrics
    temporary.write_text(json.dumps({"key": key, "aligned": aligned, "entry_error": entry, "heard": said, "on_time": on, "free": free, "uncovered": gaps, "lines": lines}, ensure_ascii=False), encoding="utf-8")
    temporary.replace(folder / "timed.json")
    return lines

# karaoke-server (beta report 2026-11-22, Ashe "Stop The Wedding!"): LRCLIB had the album timing (first line 0:07.5)
# and one labelled with the video's length but timed 7 s later; the length matched, so the late one was used. When
# the first line lands more than ENTRY_LIMIT from the singer's first phrase, the song's other timings are tried and
# the one that starts with the singer is kept.
ENTRY_LIMIT = 3.0

class WrongLyrics(RuntimeError):
    pass

WRONG_LYRICS = "The lyrics we found don't match this video. Please pick another version of the song."

def wrong_lyrics(folder: Path, meta: dict) -> bool:
    """karaoke-server (user, 2026-12-25: "Shallow does not match the lyrics real bad ... all songs that is queued in the
    future"): after everything was tried, the words are still not the ones sung, or most lines are still early or late.
    Such a song is not put on stage. The room's votes outrank the check."""
    try:
        timed = json.loads((folder / "timed.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if vote_verdict(folder, meta) == "confirmed":
        return False
    return heard.failed(timed.get("heard"), timed.get("on_time")) or heard.mistimed(timed.get("on_time"))

def old_votes(meta: dict, raw: str) -> None:
    """The same words were timed anew: the room's votes so far were about the old timing. Kept, but no longer counted."""
    mine = hashlib.sha256(raw.encode()).hexdigest()[:16]
    for vote in meta.get("lyrics_votes", []):
        if vote.get("lyrics") == mine:
            vote["lyrics"] = mine + ":old"

def vote_verdict(folder: Path, meta: dict) -> str | None:
    """karaoke-server: what the room said about these lyrics (queue.State.cast_vote): "confirmed" (2+ in sync, more than
    not), "flagged" (2+ not in sync, more than in sync) or None. Only votes about the current lyrics.lrc count."""
    try:
        lrc = (folder / "lyrics.lrc").read_text(encoding="utf-8")
    except OSError:
        return None
    mine = [v for v in meta.get("lyrics_votes", []) if v.get("lyrics") == hashlib.sha256(lrc.encode()).hexdigest()[:16]]
    up, down = sum(v.get("up", 0) for v in mine), sum(v.get("down", 0) for v in mine)
    return "flagged" if down >= 2 and down > up else "confirmed" if up >= 2 and up > down else None

async def better_timing(folder: Path, raw: str, identity: list, duration: float, meta: dict):
    """(raw, lines) of another LRCLIB timing that starts with the singer, or None. Also (karaoke-server, heard.py):
    when the words are not what is sung, of another LRCLIB record whose words are."""
    try:
        timed = json.loads((folder / "timed.json").read_text(encoding="utf-8"))
        entry = timed.get("entry_error")
    except (OSError, ValueError):
        return None
    unheard = heard.failed(timed.get("heard"), timed.get("on_time"))
    tried_key = hashlib.sha256(raw.encode()).hexdigest()[:16]
    mistimed = heard.doubtful(timed.get("on_time"))
    was_share = heard.share(timed.get("on_time"))
    # a version someone picked on the remote stays; each timing is looked at once
    verdict = vote_verdict(folder, meta)  # the room's votes outrank the start detector
    tried_key += ":" + (verdict or "") + (":unheard" if unheard else ":mistimed" if mistimed else "")
    off = verdict == "flagged" or (entry is not None and abs(entry) > ENTRY_LIMIT) or unheard or mistimed
    if not off or verdict == "confirmed" or not raw or meta.get("lyrics_chosen") or meta.get("timings_tried") == tried_key:
        return None
    meta["timings_tried"] = tried_key
    entry = entry or 0.0
    first = lambda text: (lyrics.span({"syncedLyrics": text}) or (None,))[0]
    now = first(raw)
    try:
        found = await lyrics.candidates(*identity, duration, (meta.get("source_title") or "",), exhaustive=True)
    except Exception:
        log.exception("Other lyric timings unavailable for %s", folder.name)
        if not unheard and not mistimed:
            return None
        found = []  # the words can still be timed without their stamps (below)
    lyrics.real_lengths([c for c in found if c.get("syncedLyrics")])
    # The start detector can be fooled by humming or a chant before the first line ("Anong Daratnan": 11.5 s, yet
    # fine), so another timing is used only when more LRCLIB records agree on its start than on the current one's.
    try:  # every record of the song, not only the distinct candidates
        async with lyrics.lrclib() as client:
            every = (await client.get("/api/search", params={"artist_name": identity[0], "track_name": identity[1]})).json()
    except Exception:
        every = []
    starts = [first(c.get("syncedLyrics") or "") for c in list(every) + found if c.get("syncedLyrics")]
    backing = lambda start: sum(x is not None and abs(x - start) <= 1.0 for x in starts)
    seen, options = {raw}, []
    for c in found:
        text = c.get("syncedLyrics") or ""
        start = first(text)
        if text in seen or start is None or now is None or not lyrics.fits(c, duration):
            continue
        if unheard:  # other words are wanted, not the same words timed differently
            if same_words(raw, text):
                continue
        elif abs(start - now) < 1.5 or backing(start) <= backing(now):
            continue
        seen.add(text)
        options.append((abs(start - (now - entry)), c))  # closest to where the singer really starts, first
    best = (abs(entry), None, None, None)
    best_heard = (timed.get("heard") or {}).get("agree") or 0
    trial = folder / "timing-trial"
    for _, c in sorted(options, key=lambda o: o[0])[:3 if unheard else 2]:
        trial.mkdir(exist_ok=True)
        (trial / "timed.json").unlink(missing_ok=True)
        text = c["syncedLyrics"]
        lines = await asyncio.to_thread(timed_lyrics, trial, text, stems.path(folder, "vocals"), lyrics.parse_lrc(text), c.get("length"))
        trial_timed = json.loads((trial / "timed.json").read_text(encoding="utf-8"))
        tried, said = trial_timed.get("entry_error"), trial_timed.get("heard")
        log.info("Lyrics for %s: first line %+.1fs from the singer; LRCLIB %s gives %s, heard %s", folder.name, entry, c.get("id"), tried, said)
        if unheard:  # the first record whose words are sung wins; a better one after it still replaces it
            if said and not heard.failed(said) and said.get("heard", 0) >= heard.MIN_HEARD and (said.get("agree") or 0) > best_heard:
                best, best_heard = (abs(tried or 0), text, lines, c), said["agree"]
                (trial / "timed.json").replace(folder / "timed.json")
        elif (was_share is not None and heard.share(trial_timed.get("on_time")) is not None and heard.share(trial_timed["on_time"]) < was_share):
            continue  # it starts nearer the singer, but fewer of its lines are on time
        elif not heard.failed(said) and tried is not None and (abs(tried) < best[0] - 1 or (verdict == "flagged" and abs(tried) <= ENTRY_LIMIT and best[1] is None)):
            best = (abs(tried), text, lines, c)
            (trial / "timed.json").replace(folder / "timed.json")
    freed = None
    if (unheard or mistimed) and best[1] is None and not timed.get("free"):
        # karaoke-server: no record's words are sung where they are shown. The words may still be right and their stamps
        # broken: time them without the stamps, and keep that only if they are then heard where they are shown.
        try:
            trial.mkdir(exist_ok=True)
            (trial / "timed.json").unlink(missing_ok=True)
            lines = await asyncio.to_thread(timed_lyrics, trial, raw, stems.path(folder, "vocals"), lyrics.parse_lrc(raw), meta.get("lyrics_duration"), True)
            result = json.loads((trial / "timed.json").read_text(encoding="utf-8"))
            said, on, was = result.get("heard"), result.get("on_time") or (0, 0), timed.get("on_time") or (0, 0)
            log.info("Lyrics for %s timed without their stamps: heard %s", folder.name, said)
            better = (said or {}).get("agree") or 0
            better = better > best_heard if unheard else on[0] > was[0] and (heard.share(on) or 0) > (was_share or 0) and better >= best_heard - 0.05
            if said and not heard.failed(said) and said.get("heard", 0) >= heard.MIN_HEARD and better:
                (trial / "timed.json").replace(folder / "timed.json")
                freed = lines
        except Exception:
            log.exception("Lyrics for %s could not be timed without their stamps", folder.name)
    if trial.exists():
        for f in trial.iterdir():
            f.unlink()
        trial.rmdir()
    if freed is not None:
        meta.pop("lyric_offset", None)
        old_votes(meta, raw)
        return raw, freed
    if best[1] is None:
        return None
    (folder / "lyrics.lrc").write_text(best[1], encoding="utf-8")
    meta["lyrics_duration"] = best[3].get("length") or best[3].get("duration")
    meta["timings_tried"] = hashlib.sha256(best[1].encode()).hexdigest()[:16] + ":"
    meta.pop("lyric_offset", None)
    return best[1], best[2]

def same_words(a: str, b: str) -> bool:
    """karaoke-server: two LRC texts with (nearly) the same words, whatever their timing."""
    import difflib
    words = lambda raw: [heard.norm(w) for line in lyrics.parse_lrc(raw) for w in line["text"].split() if heard.norm(w)]
    return difflib.SequenceMatcher(None, words(a), words(b), autojunk=False).ratio() >= 0.9

def sung_without_lyrics(folder: Path, lines: list[dict]) -> list:
    """karaoke-server: timed.json's "uncovered" stretches (lyrics.uncovered), worked out once for songs timed before
    it existed."""
    path = folder / "timed.json"
    try:
        timed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if "uncovered" not in timed:
        try:
            samples, rate = sf.read(stems.path(folder, "vocals"), dtype="float32")
            timed["uncovered"] = lyrics.uncovered(samples, rate, lines, len(samples) / rate)
            temporary = folder / "timed.tmp"
            temporary.write_text(json.dumps(timed, ensure_ascii=False), encoding="utf-8")
            temporary.replace(path)
        except Exception:
            log.exception("Couldn't check %s for sung parts without lyrics", folder.name)
            return []
    return timed["uncovered"]

class Removed(Exception):
    """The song left the queue while it was being prepared."""

# Video downloads still running, by video id: a song queued again reuses its download instead of starting a second.
videos = {}
# karaoke-server: audio downloads still running, by video id (the prefetcher's), so the worker waits for one
# instead of starting a second download of the same song.
audio_jobs = {}
PREFETCH_AHEAD = 3  # queued songs whose audio and video download ahead, while an earlier song is being separated
PREFETCH_PAUSE = 2  # seconds between looks at the queue
PREFETCH_AGAIN = 600  # seconds before a download that failed is tried ahead again (the worker still tries it at its turn)

def fetch_audio(video_id, folder):
    """Download a song's audio and keep what yt-dlp says about it (duration, title) in its meta.json."""
    result = youtube.download(video_id, folder)
    try:
        meta = json.loads((folder / "meta.json").read_text())
    except (OSError, ValueError):
        meta = {}
    meta.update(result)
    save_meta(folder, meta)
    return result

async def prefetch(state, cache: Path):
    """karaoke-server: download the next few queued songs' audio and video in the background, one file at a time.
    Downloads use the network, not the CPU, so they never slow the song being separated; when a song's turn
    comes it can start separating at once. A failure here is harmless: the worker downloads it itself later."""
    failed = {}  # video id -> when its download failed: tried here once, not every 2 s (36 times in 6 minutes on 2026-12-25)
    while True:
        await asyncio.sleep(PREFETCH_PAUSE)
        if state.drop_failed():
            await state.broadcast()
        for item in [i for i in state.upcoming if i["status"] == "queued" and time.time() - failed.get(i["id"], 0) > PREFETCH_AGAIN][:PREFETCH_AHEAD]:
            folder = cache / item["id"]
            try:
                if stems.ready(folder):
                    continue
                folder.mkdir(parents=True, exist_ok=True)
                if not (folder / "audio.m4a").is_file() and item["id"] not in audio_jobs:
                    job = audio_jobs[item["id"]] = asyncio.ensure_future(asyncio.to_thread(fetch_audio, item["id"], folder))
                    try:
                        await job
                    finally:
                        audio_jobs.pop(item["id"], None)
                    log.info("Prefetched audio for %s", item["id"])
                    break  # one download per pass; look at the queue again
                if not (folder / "video.mp4").is_file() and (item["id"] not in videos or videos[item["id"]].done()):
                    job = videos[item["id"]] = asyncio.ensure_future(asyncio.to_thread(fetch_video, item["id"], folder, None))
                    await job
                    log.info("Prefetched video for %s", item["id"])
                    break
            except Exception:
                failed[item["id"]] = time.time()
                log.warning("Prefetch failed for %s; it will be downloaded when its turn comes", item["id"], exc_info=True)
                metrics.record("prefetch_failed", song=item["id"], error=str(sys.exc_info()[1])[-300:])

# karaoke-server: 4K copies (youtube.download_hi) for the song on stage and the next few, once the TV has reported which
# 4K codecs it plays smoothly. One at a time, after the song is ready (a song never waits for its 4K copy; the TV picks
# it up from the next start). They take disk (a 4-minute 4K song is ~400 MB), so they live within HI_BUDGET and leave
# HI_MIN_FREE free: the least recently played copies go first (video.mp4 always stays, so nothing is lost).
HI_AHEAD = 4
HI_PAUSE = 15
HI_BUDGET = float(os.environ.get("KTVIBES_HI_BUDGET_GB", 20)) * 1e9
HI_MIN_FREE = 15e9
HI_GUESS = 600e6  # room to make before a download, bigger than most 4K songs
hi_failed = {}  # video id -> time of a failed download (retried after an hour)

def load_meta(folder: Path) -> dict:
    try:
        return json.loads((folder / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}

def make_room(state, cache: Path, keep: set) -> bool:
    """Delete least recently played 4K copies until one more fits; False if it can't (all needed, or the disk is full)."""
    copies = [(state.played.get(p.parent.name, p.stat().st_mtime), p) for p in cache.glob("*/video-hi.mp4")]
    total = sum(p.stat().st_size for _, p in copies)
    for _, path in sorted(copies):
        if total + HI_GUESS <= HI_BUDGET and shutil.disk_usage(cache).free - HI_GUESS >= HI_MIN_FREE:
            return True
        if path.parent.name in keep:
            continue
        total -= path.stat().st_size
        path.unlink(missing_ok=True)
        meta = load_meta(path.parent); meta.pop("video_hi", None); save_meta(path.parent, meta)
        log.info("Removed the 4K copy of %s to make room", path.parent.name)
    return total + HI_GUESS <= HI_BUDGET and shutil.disk_usage(cache).free - HI_GUESS >= HI_MIN_FREE

async def hi_videos(state, cache: Path):
    while True:
        await asyncio.sleep(HI_PAUSE)
        codecs = list(state.tv_codecs)
        if not codecs or youtube.HI_HEIGHT <= 1080:
            continue
        items = [i for i in [state.current, *state.upcoming[:HI_AHEAD]] if i and i.get("status") == "ready" and i.get("video")]
        for item in items:
            if item.get("video_hi") or item.get("onscreen_lyrics"):
                continue
            if state.wants_scenery(item):
                continue  # a lyric video or a still picture: the TV shows scenery instead
            folder = cache / item["id"]
            meta = load_meta(folder)
            if meta.get("video_hi") and (folder / "video-hi.mp4").is_file():
                item["video_hi"] = meta["video_hi"]; await state.broadcast(); continue
            if meta.get("video_hi_none") == sorted(codecs) or time.time() - hi_failed.get(item["id"], 0) < 3600:
                continue  # YouTube has nothing above 1080p in these codecs, or it just failed
            if not make_room(state, cache, {i["id"] for i in items}):
                break
            started = time.monotonic()
            try:
                codec = await asyncio.to_thread(youtube.download_hi, item["id"], folder, codecs)
            except Exception as exc:
                hi_failed[item["id"]] = time.time()
                log.warning("4K copy of %s failed: %s", item["id"], youtube.explain(exc))
                metrics.record("video_hi_failed", song=item["id"], error=youtube.explain(exc)[-200:])
                break
            meta = load_meta(folder)
            if codec:
                meta["video_hi"] = item["video_hi"] = codec
                meta.pop("video_hi_none", None)
                size = (folder / "video-hi.mp4").stat().st_size
                log.info("4K copy of %s ready (%s, %d MB, %.0f s)", item["id"], codec, size // 2**20, time.monotonic() - started)
                metrics.record("video_hi", song=item["id"], codec=codec, mb=size // 2**20, seconds=round(time.monotonic() - started))
            else:
                meta["video_hi_none"] = sorted(codecs)
            save_meta(folder, meta)
            await state.broadcast()
            break  # one download per pass

async def run(state, cache: Path):
    while True:
        state.wake.clear()
        item = next((i for i in state.upcoming if i["status"] == "queued"), None)
        if item is None:
            await state.wake.wait()
            continue
        folder = cache / item["id"]
        timing, separated = {}, False  # karaoke-server: for the song_prepared metric
        def check():
            # A removed song stops holding up the queue; a download already running finishes on its own.
            if item is not state.current and item not in state.upcoming:
                raise Removed
        try:
            folder.mkdir(parents=True, exist_ok=True)
            meta_path = folder / "meta.json"
            try:
                meta = json.loads(meta_path.read_text())
            except (OSError, ValueError):
                meta = {}
            # The (larger, optional) video downloads while the audio is fetched and separated.
            video = None
            if not (folder / "video.mp4").is_file():
                video = videos.get(item["id"])
                if video is None or video.done():
                    video = videos[item["id"]] = asyncio.ensure_future(asyncio.to_thread(fetch_video, item["id"], folder, reporter(state, item, "video")))
            if not stems.ready(folder):
                # Songs cached as WAV or FLAC convert in seconds instead of separating again.
                gain = await asyncio.to_thread(stems.migrate, folder, meta.get("stem_gain"))
                if gain is None:
                    if not (folder / "audio.m4a").is_file() and (job := audio_jobs.get(item["id"])) and not job.done():
                        # karaoke-server: the prefetcher is already downloading it: wait for that, then read its meta.
                        item["status"], item["step"], item["progress"] = "downloading", "audio", 0.0
                        await state.broadcast()
                        while not job.done():
                            await asyncio.wait({job}, timeout=0.5)
                            check()
                        try:
                            meta.update(json.loads(meta_path.read_text()))
                        except (OSError, ValueError):
                            pass
                    if not (folder / "audio.m4a").is_file():
                        item["status"], item["step"], item["progress"] = "downloading", "audio", 0.0
                        await state.broadcast()
                        t_download = time.monotonic()
                        meta.update(await asyncio.to_thread(youtube.download, item["id"], folder, reporter(state, item, "audio")))
                        timing["download_s"] = round(time.monotonic() - t_download, 1)
                        check()
                    item["status"], item["step"], item["progress"] = "separating", None, None
                    expect_step(item, "separating", meta.get("duration"))
                    await state.broadcast()
                    # karaoke-server: separation_model tells Mel-Band RoFormer songs from HTDemucs ones (no field: HTDemucs)
                    meta["separation_seconds"], gain, meta["separation_model"] = await asyncio.to_thread(separate, folder / "audio.m4a", folder)
                    separated = True
                    learn_step("separating", meta["separation_seconds"], meta.get("duration"))
                meta["stem_gain"] = gain
                save_meta(folder, meta)  # the gain must survive even if a later step fails
            check()
            if video and not video.done():
                item["status"], item["step"], item["progress"] = "downloading", "video", 0.0
                await state.broadcast()
                while not video.done():
                    await asyncio.wait({video}, timeout=0.5)
                    check()
            if video and (warning := await video):
                item["video_warning"] = warning
            item["video"] = (folder / "video.mp4").is_file()
            item["video_30"] = (folder / "video-30.mp4").is_file()  # karaoke-server: 30 fps fallback for 60 fps videos
            item["video_hi"] = meta.get("video_hi") if (folder / "video-hi.mp4").is_file() else None  # karaoke-server: 4K copy
            item["duration"] = sf.info(stems.path(folder, "no_vocals")).duration
            # karaoke-server: a video that is one unmoving picture gets scenery (still.py); checked while the lyrics are timed
            still_check = asyncio.ensure_future(asyncio.to_thread(still.check, folder / "video.mp4", item["duration"], meta.get("still"))) if item["video"] else None
            # Where the song stops, before any trailing silence: Classic scores it there. Remembered per stem
            # file, and left unset (the TV waits for the file's end) if a stem can't be read.
            stamps = [p.stat().st_mtime for name in stems.NAMES if (p := stems.path(folder, name))]
            meta.pop("music_end", None)  # the old instrumental-only value
            known = meta.get("song_end")
            if stamps and not (isinstance(known, list) and len(known) == 2 and known[0] == stamps):
                end = await asyncio.to_thread(stems.song_end, folder)
                known = meta["song_end"] = [stamps, end] if end else None
            if stamps and known:
                item["music_end"] = known[1]
            # karaoke-server: every song equally loud (user, 2026-12-25); measured once per stem file, kept in meta.json
            loud = meta.get("loudness")
            if stamps and not (isinstance(loud, list) and len(loud) == 2 and loud[0] == stamps):
                measured = await asyncio.to_thread(stems.loudness, folder)
                loud = meta["loudness"] = [stamps, measured] if measured else None
            item["gain"] = stems.level(loud[1]) if stamps and loud else float(meta.get("stem_gain") or 1)
            item["status"], item["step"], item["progress"] = "syncing", None, None
            expect_step(item, "syncing", item["duration"])
            syncing_from = time.monotonic()
            await state.broadcast()
            # karaoke-server: the song on Spotify, looked up once (kept in meta.json): album cover, exact length,
            # explicit flag (Family-friendly mode) and year
            if "spotify" not in meta and spotify.enabled():
                try:
                    found = await asyncio.to_thread(spotify.find_track, item["artist"], item["title"])
                    meta["spotify"] = {k: found[k] for k in ("id", "duration", "explicit", "year")} if found else {}
                    meta["cover"] = found["cover"] if found else ""
                except Exception:
                    log.warning("Spotify lookup failed for %s", item["id"], exc_info=True)
            identity = [item["artist"], item["title"]]
            cached = (folder / "lyrics.lrc").read_text(encoding="utf-8") if (folder / "lyrics.lrc").is_file() else ""
            raw = ""
            same = meta.get("lyrics_identity") == identity
            if same and lyrics.parse_lrc(cached):
                raw = cached
                item["lyrics"] = lyrics.parse_lrc(cached)
            elif same and time.time() - meta.get("lyrics_checked", 0) < LYRICS_RECHECK:
                pass  # LRCLIB had none recently; "Lyrics language…" on the remote still searches
            else:
                try:
                    result = await lyrics.fetch(*identity, item["duration"], (meta.get("source_title") or "",), (meta.get("spotify") or {}).get("duration"))
                    raw, item["lyrics"] = result["raw"], result["lines"]
                    meta["lyrics_duration"] = result.get("duration")
                    # A miss is remembered for a week, so a later LRCLIB addition is still picked up.
                    meta["lyrics_identity"], meta["lyrics_checked"] = identity, time.time()
                    meta.pop("lyric_offset", None)  # a nudge for other lyrics no longer fits
                    meta.pop("lyrics_chosen", None)
                    if result["raw"]:
                        (folder / "lyrics.lrc").write_text(result["raw"], encoding="utf-8")
                    else:
                        (folder / "lyrics.lrc").unlink(missing_ok=True)
                except Exception:
                    log.exception("Lyrics unavailable for %s", item["id"])
                    item["lyrics_warning"] = "Lyrics unavailable; audio is ready."
            if item["lyrics"]:
                try:
                    item["lyrics"] = await asyncio.to_thread(timed_lyrics, folder, raw, stems.path(folder, "vocals"), item["lyrics"], meta.get("lyrics_duration"))
                    if (better := await better_timing(folder, raw, identity, item["duration"], meta)):
                        raw, item["lyrics"] = better
                    item["uncovered"] = await asyncio.to_thread(sung_without_lyrics, folder, item["lyrics"])
                    lyrics.line_starts(item["lyrics"])  # cheap, so kept out of the timing cache
                    # karaoke-server: a duet's lines are green (her), blue (him) or yellow (both), see voices.py
                    for line, part in zip(item["lyrics"], await asyncio.to_thread(voices.parts, folder, item["lyrics"], item["artist"], item["title"], meta.get("source_title") or "") or []):
                        if part:
                            line["part"] = part
                except Exception:
                    log.exception("Word timing unavailable for %s", item["id"])
                if await asyncio.to_thread(wrong_lyrics, folder, meta):
                    save_meta(folder, meta)
                    raise WrongLyrics(WRONG_LYRICS)
            item["offset"] = float(meta.get("lyric_offset") or 0)
            # karaoke-server: a lyric video (its own words on screen) can be swapped for scenery on the TV
            # the kind search gave when it was queued (it saw the channel); otherwise read off the YouTube title
            item["kind"] = meta["kind"] = item.get("kind") or meta.get("kind") or youtube.kind(meta.get("source_title") or "")
            # scenery may replace a lyric video (its own words clash) or an audio upload (a still picture), user 2026-11-22
            # ... or any video that is a still picture, whatever its label or the Display setting (user 2026-12-25)
            if still_check and (found := await still_check):
                meta["still"] = found
                item["still"] = found[1]
            item["scenery_ok"] = item["kind"] in ("lyric", "audio") or bool(item.get("still"))
            # karaoke-server: a last-resort lyric video (onscreen.py): with no native lyrics, its words on screen are the
            # lyrics, so they must be confirmed first; a failed check is kept, and the song is not played
            if item.get("onscreen") and not item.get("lyrics"):
                if not isinstance(meta.get("onscreen_lyrics"), bool):
                    if not item["video"]:
                        raise onscreen.NoLyricsOnScreen("The lyric video could not be downloaded, so it can't be sung: try again later")
                    meta["onscreen_check"] = await asyncio.to_thread(onscreen.check, folder / "video.mp4", stems.path(folder, "vocals"))
                    meta["onscreen_lyrics"] = meta["onscreen_check"]["ok"]
                    save_meta(folder, meta)
                if not meta["onscreen_lyrics"]:
                    raise onscreen.NoLyricsOnScreen(onscreen.MESSAGE)
                # the TV always shows this video (never scenery, blurred or hidden): it is the lyrics
                item["onscreen_lyrics"], item["scenery_ok"] = True, False
            elif item.get("onscreen"):
                item.pop("onscreen")  # LRCLIB had the lyrics after all: an ordinary song
            # karaoke-server: the album cover from Spotify, looked up once per song (kept in meta.json)
            if meta.get("cover"):
                item["cover"] = meta["cover"]
            item["explicit"] = bool((meta.get("spotify") or {}).get("explicit"))
            meta.update(duration=item["duration"], artist=item["artist"], title=item["title"])
            item["number"] = songbook.assign(cache, meta)
            save_meta(folder, meta)
            check()
            learn_step("syncing", time.monotonic() - syncing_from, item["duration"])
            item["status"], item["step"], item["progress"] = "ready", None, None
            # karaoke-server: how long this song took to get ready, and what came out of it
            try:
                timed = json.loads((folder / "timed.json").read_text()) if (folder / "timed.json").is_file() else {}
            except (OSError, ValueError):
                timed = {}
            video_file = folder / "video.mp4"
            metrics.record("song_prepared", song=item["id"], title=item["title"], artist=item["artist"], singer=item.get("singer", ""),
                           duration=round(item.get("duration") or 0), waited_s=round(time.time() - item.get("added", time.time()), 1),
                           syncing_s=round(time.monotonic() - syncing_from, 1), separated=separated,
                           separation_s=round(meta.get("separation_seconds") or 0, 1) if separated else 0,
                           separation_model=meta.get("separation_model", "htdemucs") if separated else "", **timing,
                           lyrics_lines=len(item.get("lyrics") or []), aligned=timed.get("aligned"),
                           lyrics_heard=(timed.get("heard") or {}).get("agree"),
                           video=item.get("video", False), video_fps=round(youtube.video_fps(video_file)) if video_file.is_file() else 0,
                           video_30=item.get("video_30", False), video_warning=item.get("video_warning", ""),
                           onscreen_lyrics=item.get("onscreen_lyrics", False), still=item.get("still", False))
            item.pop("since", None); item.pop("expect", None)
            state.promote()
        except Removed:
            # Undoing the removal puts it back as queued, to be prepared again (fast from cache).
            log.info("Stopped preparing %s: removed from the queue", item["id"])
            item["status"], item["step"], item["progress"] = "queued", None, None
        except Exception as exc:
            log.exception("Preparation failed for %s", item["id"])
            item["status"] = "error"
            missing = missing_tools()
            # A missing ffmpeg or Node.js surfaces as an obscure "WinError 2"; say what to fix instead.
            item["failed_at"], item["gone"] = time.time(), youtube.gone(exc)  # karaoke-server: see State.drop_failed
            if item["gone"]:
                state.gone[item["id"]] = time.time()
            item["error"] = f"{' and '.join(missing)} not found. Install, open a new terminal, restart KTVibes, then Retry." if missing else youtube.explain(exc)
            if isinstance(exc, (onscreen.NoLyricsOnScreen, WrongLyrics)):
                item["error"] = str(exc)  # karaoke-server: said as it is
            metrics.record("prep_error", song=item["id"], title=item["title"], error=str(exc)[-300:], bot_check=bool(youtube.BOT_CHECK.search(str(exc))))
            state.promote()
        await state.broadcast()
