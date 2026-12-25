"""karaoke-server: are these the words that are sung? An independent check of a song's lyrics (user, 2026-11-28).

The aligner places any words somewhere, so it can't tell wrong lyrics from right ones (study, research/lyric-sync in
the notes repo: "Papahiram" aligned 85% of its lines with lyrics the singer never sings). A speech recogniser can:
Whisper writes down what it hears in the lead vocals, with word times, and a lyric line "agrees" when at least half
of its words are heard within PAD seconds of where the line is shown. On the 40 songs the room had voted on, songs
with wrong lyrics or another version's lyrics agreed on 0-29% of their lines, every song voted in sync on 71-100%.

Whisper's guess of the language decides what it hears ("Ikaw at Ako" was taken for French: 17%; as Tagalog: 100%), so a
low score is checked again with each of RETRY languages before it counts. Lyrics not written in Latin letters are not
judged. The transcript is kept beside the stems (heard.json), so other lyrics for the same song are judged at once.
The model is loaded for the check and freed again: the GPU's memory is needed by the separation models."""
import difflib
import json
import logging
import os
from pathlib import Path
import re
import threading
import unicodedata

log = logging.getLogger(__name__)
MODEL = "large-v3-turbo"
ENABLED = os.environ.get("KTVIBES_LYRICS_CHECK", "on").lower() != "off"
PAD = 2.0  # seconds around a line in which its words must be heard
MIN_AGREE = 0.5  # lyrics with fewer agreeing lines are not this recording's lyrics
JUDGED, MISTIMED = 8, 0.65  # lines heard before there is a verdict on the timing; the share of them that must be on time
DOUBTFUL = 0.85  # under this share on time, another way of timing is tried
PLAINLY = 0.8  # with this share on time the lyrics are the right ones, whatever the word check says
MIN_HEARD = 8  # lines with singing heard near them needed for a verdict
RETRY = ("en", "tl")  # the languages sung here; a low score is checked again as each of them
_lock = threading.Lock()

def norm(word: str) -> str:
    word = unicodedata.normalize("NFKD", str(word).lower())
    return re.sub(r"[^a-z0-9]", "", "".join(c for c in word if not unicodedata.combining(c)))

def similar(a: str, b: str) -> bool:
    return a == b or (len(a) >= 4 and len(b) >= 4 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.75)

def agreement(lines: list[dict], words: list[dict]) -> dict:
    """{"heard": lines with singing heard near them, "agree": share of those whose words are what was heard}."""
    said = [(norm(w["w"]), w["s"]) for w in words if norm(w["w"])]
    agree = heard = 0
    for line in lines:
        units = [u for u in (line.get("units") or []) if norm(u[0])]
        if len(units) < 3:
            continue
        start, end = units[0][1] - PAD, units[-1][2] + PAD
        near = [w for w, t in said if start <= t <= end]
        if len(near) < 2:
            continue
        heard += 1
        agree += sum(any(similar(norm(u[0]), w) for w in near) for u in units) >= len(units) / 2
    return {"heard": heard, "agree": round(agree / heard, 2) if heard else None}

# The commonest words of the languages sung here. Whisper guesses the language from the first 30 s, which in a
# vocal stem is often an intro with little singing ("Ikaw at Ako" was taken for French), so the lyrics say it instead.
COMMON = {"en": set("the you and i to a me my in it of that is on your we be for all im dont love know with so but its when this just".split()),
          "tl": set("ang ng sa ko mo ka ako ikaw at na hindi lang kung mga ito siya naman ay ni kay para pa din rin ba di sayo akin ating tayo".split())}

def written(lines: list[dict]) -> str | None:
    """The language the lyrics are written in, when it is clearly one of RETRY; else None (Whisper guesses)."""
    words = [norm(w) for line in lines for w in str(line.get("text") or "").split()]
    words = [w for w in words if w]
    if len(words) < 20:
        return None
    share = {language: sum(w in common for w in words) / len(words) for language, common in COMMON.items()}
    first, second = sorted(share, key=share.get, reverse=True)[:2]
    return first if share[first] >= 0.15 and share[first] >= 1.5 * share[second] else None

def failed(check: dict | None, on: list | tuple | None = None) -> bool:
    """True when the check says these are not the song's lyrics (no check, or too little heard: no verdict). Mumbled or
    layered singing is misheard ("Glimpse of Us", "Sugar"), so lines that are heard on time (on_time) outrank it: with
    another song's lyrics at most 6 of 18 were, over the whole library (2026-12-25)."""
    if on and on[1] >= JUDGED and on[0] >= PLAINLY * on[1]:
        return False
    return bool(check) and check.get("agree") is not None and check.get("heard", 0) >= MIN_HEARD and check["agree"] < MIN_AGREE

def _transcribe(vocals: Path, languages: list) -> list[dict]:
    """One transcript per language asked for (None: Whisper's own guess): [{"language", "asked", "words"}]."""
    import torch
    import whisper
    def listen(device):
        model = whisper.load_model(MODEL, device=device)
        try:
            out = []
            for language in languages:
                result = model.transcribe(str(vocals), word_timestamps=True, condition_on_previous_text=False,
                                          fp16=device == "cuda", language=language)
                out.append({"language": result.get("language"), "asked": language,
                            "words": [{"w": w["word"], "s": round(w["start"], 2), "e": round(w["end"], 2)}
                                      for segment in result["segments"] for w in segment.get("words", [])]})
            return out
        finally:
            del model
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
    with _lock:
        if torch.cuda.is_available():
            try:
                return listen("cuda")
            except torch.OutOfMemoryError:  # slower on the processor, but the song still gets its check
                log.warning("The graphics card is full: the lyrics check runs on the processor")
            torch.cuda.empty_cache()
        return listen("cpu")

def check(vocals: Path, lines: list[dict]) -> dict | None:
    """{"agree", "heard", "language"} for these timed lines against what is sung in `vocals`, or None when there is
    nothing to judge (the check is off or unavailable, no lines in Latin letters). Transcripts are cached."""
    if not ENABLED or sum(len([u for u in (line.get("units") or []) if norm(u[0])]) >= 3 for line in lines) < MIN_HEARD:
        return None
    vocals = Path(vocals)
    cache = vocals.parent / "heard.json"
    key = f"{MODEL}:{vocals.name}:{vocals.stat().st_mtime_ns}:{vocals.stat().st_size}"
    try:
        saved = json.loads(cache.read_text(encoding="utf-8"))
        transcripts = saved["transcripts"] if saved.get("key") == key else []
    except (OSError, ValueError, KeyError):
        transcripts = []

    def best():
        scored = [(agreement(lines, t["words"]), t) for t in transcripts]
        scored = [(a, t) for a, t in scored if a["agree"] is not None]
        if not scored:
            return None
        a, t = max(scored, key=lambda pair: (pair[0]["agree"], pair[0]["heard"]))
        return {**a, "language": t["language"]}

    def listen(languages):
        languages = [l for l in languages if not any(t["asked"] == l or (l and t["language"] == l) for t in transcripts)]
        if languages:
            transcripts.extend(_transcribe(vocals, languages))
            temporary = cache.with_suffix(".tmp")
            temporary.write_text(json.dumps({"key": key, "transcripts": transcripts}, ensure_ascii=False), encoding="utf-8")
            temporary.replace(cache)

    try:
        result = None
        # the lyrics' own language first; a low score is checked with Whisper's guess and the other languages sung
        # here before it counts (a wrong language hears other words)
        for language in dict.fromkeys((written(lines), None, *RETRY)):
            listen([language])
            result = best()
            if result is not None and not failed(result) and result["heard"] >= MIN_HEARD:
                break
        return result
    except Exception:
        log.exception("Lyrics check unavailable for %s", vocals.parent.name)
        return None

# Sections of a song that are early or late (user, 2026-12-25: "sometimes the lyrics is too fast, sometimes too slow on
# the same song") ------------------------------------------------------------------------------------------------------
# One shift for the whole song can't fix lyrics whose verses are off by different amounts, and the word alignment looks
# only +-0.4 s around a line. Whisper's word times say where each line really is; the aligner then places its words.
OFF = 0.6  # seconds a line must be off before it is moved: less is left to the word alignment

def offsets(lines: list[dict], words: list[dict]) -> dict[int, tuple[float, int]]:
    """{line index: (seconds from where it is shown to where it is heard, words that say so)}. The lyrics and the
    transcript are matched word by word in order; of equal matches (a repeated chorus) the nearest in time wins."""
    import statistics
    sung = [(norm(u[0]), u[1], i) for i, line in enumerate(lines) for u in line.get("units") or [] if norm(u[0])]
    said = [(norm(w["w"]), w["s"]) for w in words if norm(w["w"])]
    if not sung or not said:
        return {}
    known: dict = {}
    def same(a, b):
        if (a, b) not in known:
            known[a, b] = similar(a, b)
        return known[a, b]
    n, m = len(sung), len(said)
    best = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        row, below = best[i], best[i + 1]
        word, at, _ = sung[i]
        for j in range(m - 1, -1, -1):
            score = max(below[j], row[j + 1])
            if same(word, said[j][0]):
                score = max(score, below[j + 1] + 1 - min(abs(said[j][1] - at), 60) * 0.005)
            row[j] = score
    found: dict[int, list[float]] = {}
    i = j = 0
    while i < n and j < m:
        word, at, line = sung[i]
        if same(word, said[j][0]) and best[i][j] == best[i + 1][j + 1] + 1 - min(abs(said[j][1] - at), 60) * 0.005:
            found.setdefault(line, []).append(said[j][1] - at)
            i, j = i + 1, j + 1
        elif best[i][j] == best[i + 1][j]:
            i += 1
        else:
            j += 1
    size: dict[int, int] = {}
    for _, _, line in sung:
        size[line] = size.get(line, 0) + 1
    out = {}
    for line, off in found.items():
        middle = statistics.median(off)
        near = sum(abs(o - middle) <= 0.5 for o in off)
        if near >= max(2, size[line] / 2):  # half of the line's words say the same
            out[line] = (middle, near)
    return out

def moved(lines: list[dict], words: list[dict]) -> list[dict] | None:
    """A copy of the lines with the stamps of early and late sections put where they are heard, words untimed there;
    None when nothing is off. A line is moved when the next line heard before or after it is off the same way, or when
    at least four of its words agree; lines not heard go along with moved lines on both sides of them."""
    import copy
    found = offsets(lines, words)
    known = sorted(found)
    shift: dict[int, float] = {}
    for at, index in enumerate(known):
        by, count = found[index]
        beside = [found[i][0] for i in known[max(0, at - 1):at] + known[at + 1:at + 2]]
        if abs(by) > OFF and (count >= 4 or any(abs(other) > OFF and (other > 0) == (by > 0) for other in beside)):
            shift[index] = by
    if not shift:
        return None
    for before, after in zip(known, known[1:]):
        for index in range(before + 1, after):
            if before in shift and after in shift:
                part = (index - before) / (after - before)
                shift[index] = shift[before] * (1 - part) + shift[after] * part
            elif before in shift and (not lines[index]["text"] or lines[index]["t"] <= lines[before]["t"] + shift[before]):
                shift[index] = shift[before]  # the pause after the section, or a line it would otherwise overtake
            elif after in shift and lines[index]["t"] >= lines[after]["t"] + shift[after]:
                shift[index] = shift[after]
    if known[-1] in shift:  # and what follows the last line heard
        for index in range(known[-1] + 1, len(lines)):
            shift[index] = shift[known[-1]]
    new = copy.deepcopy(lines)
    for index, by in shift.items():
        new[index]["t"] = round(max(0.0, new[index]["t"] + by), 2)
        new[index].pop("units", None)
    last = 0.0
    for index, line in enumerate(new):  # lines keep their order; one that isn't moved gives way to those that are
        if index not in shift:
            ahead = [new[i]["t"] for i in range(index + 1, len(new)) if i in shift][:1]
            if ahead and line["t"] > ahead[0]:
                line["t"] = ahead[0]
                line.pop("units", None)
        if line["t"] < last:
            line["t"] = last
            line.pop("units", None)
        last = line["t"]
    return new

def on_time(lines: list[dict], words: list[dict]) -> tuple[int, int]:
    """(lines heard within OFF seconds of where they are shown, lines heard at all)."""
    found = offsets(lines, words)
    return sum(abs(by) <= OFF for by, _ in found.values()), len(found)


def mistimed(on: list | tuple | None) -> bool:
    """True when the final check (on_time) finds too many lines early or late."""
    return bool(on) and on[1] >= JUDGED and on[0] < MISTIMED * on[1]

def share(on: list | tuple | None) -> float | None:
    """The share of the heard lines that are on time; None when too few were heard to say."""
    return on[0] / on[1] if on and on[1] >= JUDGED else None

def doubtful(on: list | tuple | None) -> bool:
    """True when another way of timing the song is worth a try, though it may still be sung as it is."""
    part = share(on)
    return part is not None and part < DOUBTFUL

def transcript(vocals: Path, lines: list[dict]) -> list[dict] | None:
    """The kept transcript these lines agree with best (see check), or None."""
    try:
        kept = json.loads((Path(vocals).parent / "heard.json").read_text(encoding="utf-8"))["transcripts"]
    except (OSError, ValueError, KeyError):
        return None
    scored = [(agreement(lines, t["words"])["agree"] or 0, len(t["words"]), t["words"]) for t in kept]
    return max(scored, key=lambda s: s[:2])[2] if scored else None

if __name__ == "__main__":  # python -m ktvibes.heard --download: fetch the model (install-native.sh)
    import sys
    if "--download" in sys.argv:
        import whisper
        whisper._download(whisper._MODELS[MODEL], os.path.expanduser("~/.cache/whisper"), False)
        print("ready:", MODEL)
