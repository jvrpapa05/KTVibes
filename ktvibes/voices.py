"""karaoke-server: who sings each line of a duet (user, 2026-12-25: "Green only exists for duet songs, so you must also
identify male and female voice. Where at the duet the green is for female, and blue for a male"; yellow for both).

The line's sound in the separated lead vocals goes through the word aligner's own model (MMS, layers 4 and 6), and a small
linear classifier says how female it sounds (voices.npz, trained on 2,275 lines of 85 singers in the user's library, English
and Tagalog). On singers left out of the training it was right on 94% of the women's lines and 95% of the men's; 99% where it
was sure. Pitch alone fails: men and women sing many duets in the same range.

The second voice of a line sung together stays in the instrumental stem (the karaoke model takes only the lead out), so for
a duet the all-vocals model is run on that stem and the backing voice is listened to as well.
When in doubt a song is not a duet and stays all blue: a wrong colour would make the wrong guest sing."""
import json
import logging
import math
from pathlib import Path
import re
import time
import urllib.parse
import urllib.request
import numpy as np

log = logging.getLogger(__name__)
VERSION = 2
CREDITS = re.compile(r"\s&\s|,|\bfeat\b|\bft\b|\bwith\b|\band\b|\s[x×]\s|\bduet\b", re.I)  # names of more than one singer
SWITCH = 1.5  # how much evidence (log odds) it takes to change singers between two lines
LINES = 4  # lines each voice needs in a duet, and the share of all lines
SHARE, SHARE_UNNAMED = 0.12, 0.25
# Mean certainty of each voice's lines; higher when no second singer is credited. In the library every credited song from 0.65
# up was a real duet but one ("Baby", see same_sex) and the next one down had 0.54; uncredited, solo songs reach 0.78.
SURE, SURE_UNNAMED = 0.64, 0.85
SURE_CREDITED = 0.58  # enough when the credits themselves say a man and a woman
APART = 2.0  # log odds between the two voices of a song for centred()
TRIES = 10  # for the singers' look-up
LOUD, OTHER = -6.0, -10.0  # dB the backing voice is under the lead: this loud both sing; from here on if it is the other sex
_weights = None

def _female(samples) -> float:
    """0 (male) ... 1 (female) for one line of 16 kHz mono; 0.5 when there is too little to hear."""
    global _weights
    import torch
    from . import align
    if _weights is None:
        with np.load(Path(__file__).with_name("voices.npz")) as kept:
            _weights = kept["weights"], float(kept["bias"])
    if len(samples) < 8000 or float(np.sqrt(np.mean(np.square(samples)))) < 0.004:
        return 0.5
    with align._lock:
        _, model = align._load()
        clip = torch.as_tensor(np.asarray(samples, dtype=np.float32), device=next(model.parameters()).device)
        with torch.inference_mode():
            layers, _ = getattr(model, "model", model).extract_features((clip / clip.std())[None], num_layers=6)
        found = np.concatenate([layers[i][0].mean(0).float().cpu().numpy() for i in (3, 5)])
    return 1 / (1 + math.exp(-max(-30, min(30, float(found @ _weights[0]) + _weights[1]))))

def _females(clips: list) -> list[float]:
    from . import align
    return align.anywhere(lambda: [_female(clip) for clip in clips])()

def smooth(scores: list[float], own: list[bool] = ()) -> list[str]:
    """"f" or "m" per line. Neighbouring lines usually have the same singer, so a doubtful line goes with them; a line in
    `own` (an answer in brackets) is judged alone."""
    odds = [math.log(min(max(s, .02), .98) / (1 - min(max(s, .02), .98))) for s in scores]
    alone = {i for i, flag in enumerate(own) if flag}
    order = [i for i in range(len(scores)) if i not in alone]
    best, back = {"f": 0.0, "m": 0.0}, []
    for n, i in enumerate(order):
        new, came = {}, {}
        for voice, sign in (("f", 1), ("m", -1)):
            other = "m" if voice == "f" else "f"
            came[voice] = voice if n == 0 or best[voice] >= best[other] - SWITCH else other
            new[voice] = (best[voice] if came[voice] == voice else best[other] - SWITCH) + sign * odds[i] / 2
        best = new
        back.append(came)
    out = {i: "f" if odds[i] > 0 else "m" for i in alone}
    voice = max(best, key=best.get)
    for i, came in zip(reversed(order), reversed(back)):
        out[i] = voice
        voice = came[voice]
    return [out[i] for i in range(len(scores))]

def centred(scores: list[float]) -> list[float]:
    """The scores with the limit halfway between the song's own two voices, for a duet known to be a man and a woman: Lady
    Gaga sings low in "Die With A Smile" (her verse 0.6-0.75, his 0.01-0.2)."""
    odds = [math.log(min(max(s, .02), .98) / (1 - min(max(s, .02), .98))) for s in scores]
    heard = np.array([o for s, o in zip(scores, odds) if s != 0.5])  # 0.5: nothing to hear
    if len(heard) < 2 * LINES:
        return scores
    low, high = np.percentile(heard, 10), np.percentile(heard, 90)
    for _ in range(20):
        near = abs(heard - low) < abs(heard - high)
        if near.all() or not near.any():
            return scores
        low, high = heard[near].mean(), heard[~near].mean()
    if high - low < APART:
        return scores
    return [s if s == 0.5 else 1 / (1 + math.exp((low + high) / 2 - o)) for s, o in zip(scores, odds)]

def is_duet(scores: list[float], voices: list[str], named: bool, sure: float | None = None) -> bool:
    """A man and a woman who each sing a real part of the song."""
    for voice in "fm":
        mine = [s if voice == "f" else 1 - s for s, v in zip(scores, voices) if v == voice]
        if len(mine) < LINES or len(mine) < len(scores) * (SHARE if named else SHARE_UNNAMED):
            return False
        if sum(mine) / len(mine) < (sure or (SURE if named else SURE_UNNAMED)):
            return False
    return True

def together(voice: str, backing: float, under: float) -> bool:
    """Do both sing? `backing`: how female the backing voice sounds; `under`: its level against the lead in dB."""
    other = backing >= 0.7 if voice == "m" else backing <= 0.3
    return under >= LOUD or (under >= OTHER and other)

def singers(artist: str, title: str, source: str = "") -> list[str]:
    """The names credited: "Lady Gaga, Bradley Cooper" or "Justin Bieber" + "Baby ft. Ludacris"."""
    guests = re.search(r"\b(?:feat|ft|featuring|with)\b\.?\s+([^()\[\]|]+)", f"{title} | {source}", re.I)
    names = CREDITS.split(artist) + (CREDITS.split(guests[1]) if guests else [])
    return list(dict.fromkeys(name.strip(" .") for name in names if name.strip(" .")))

def gender(name: str, known: Path) -> str | None:
    """"male" or "female" for a solo singer in MusicBrainz, "" for a band or an unknown name, None without an answer.
    Answers are kept in `known`: the service is often too busy, so it is asked up to TRIES times, once per singer."""
    try:
        kept = json.loads(known.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        kept = {}
    if name.casefold() in kept:
        return kept[name.casefold()]
    query = urllib.parse.urlencode({"query": f'artist:"{name}"', "fmt": "json", "limit": 3})
    request = urllib.request.Request("https://musicbrainz.org/ws/2/artist?" + query, headers={"User-Agent": "KTVibes"})
    for _ in range(TRIES):
        time.sleep(1.5)  # its limit is one request a second
        try:
            with urllib.request.urlopen(request, timeout=8) as response:
                found = [a for a in json.load(response)["artists"] if a["name"].casefold() == name.casefold()]
        except (OSError, ValueError, KeyError):
            continue
        kept[name.casefold()] = answer = (found[0].get("gender") or "") if found else ""
        temporary = known.with_suffix(".tmp")
        temporary.write_text(json.dumps(kept, ensure_ascii=False), encoding="utf-8")
        temporary.replace(known)
        return answer
    return None

def credited(names: list[str], known: Path) -> str | None:
    """"mixed" when the credited singers are known to be men and women, "same" when all are men or all women (no duet for us,
    however they sound: a young Justin Bieber sounds like a woman), "" when that can't be known, None without an answer."""
    if len(names) < 2:
        return ""
    found = [gender(name, known) for name in names]
    if {"male", "female"} <= set(found):
        return "mixed"
    if None in found:
        return None
    return "same" if len(set(found)) == 1 and found[0] in ("male", "female") else ""

def _level(samples) -> float:
    return 20 * math.log10(float(np.sqrt(np.mean(np.square(samples)))) + 1e-6) if len(samples) else -120.0

def listen(folder: Path, lines: list[dict], named: bool, mixed=lambda: False) -> list[str | None] | None:
    """Per line "f", "m", "b" (both) or None (no words); None when the song isn't a duet of a man and a woman.
    mixed(): do the credits say it is one? Asked only when the voices alone don't."""
    import soundfile as sf
    import torch
    import torchaudio.functional as F
    from . import separate, stems
    sung = [i for i, line in enumerate(lines) if line.get("text") and line.get("units")]
    if len(sung) < 2 * LINES:
        return None
    def load(name):
        data, rate = sf.read(stems.path(folder, name), dtype="float32", always_2d=True)
        return torch.from_numpy(data.T.copy()), rate
    def cut(samples, i):
        start, end = lines[i]["units"][0][1], lines[i]["units"][-1][2]
        return samples[int(start * 16000):int(min(max(end, start + 0.6), start + 8) * 16000)]
    data, rate = load("vocals")
    lead = F.resample(data.mean(0), rate, 16000).numpy()
    scores = _females([cut(lead, i) for i in sung])
    alone = [lines[i]["text"].strip().startswith("(") for i in sung]
    voices = smooth(scores, alone)
    if not is_duet(scores, voices, named):
        if not mixed():
            return None
        scores = centred(scores)
        voices = smooth(scores, alone)
        if not is_duet(scores, voices, True, SURE_CREDITED):
            return None
    data, rate = load("no_vocals")
    backing = F.resample(separate.all_vocals(F.resample(data, rate, separate.SAMPLE_RATE)).mean(0), separate.SAMPLE_RATE, 16000).numpy()
    parts: list[str | None] = [None] * len(lines)
    under = [_level(cut(backing, i)) - _level(cut(lead, i)) for i in sung]
    close = [n for n, level in enumerate(under) if level >= OTHER]
    behind = dict(zip(close, _females([cut(backing, sung[n]) for n in close])))
    for n, (i, voice) in enumerate(zip(sung, voices)):
        parts[i] = "b" if n in behind and together(voice, behind[n], under[n]) else voice
    return parts

def parts(folder: Path, lines: list[dict], artist: str, title: str = "", source: str = "") -> list[str | None] | None:
    """listen(), kept in voices.json for these lines and stems. Never raises: without an answer the lyrics stay blue."""
    from . import stems
    try:
        key = [VERSION, stems.path(folder, "vocals").stat().st_mtime, [[line.get("t"), line.get("text")] for line in lines]]
        kept = folder / "voices.json"
        try:
            saved = json.loads(kept.read_text(encoding="utf-8"))
            if saved["key"] == key:
                return saved["parts"]
        except (OSError, ValueError, KeyError):
            pass
        answers = []
        def ask():
            if not answers:
                answers.append(credited(singers(artist, title, source), folder.parent / "singers.json"))
            return answers[0]
        found = listen(folder, lines, bool(CREDITS.search(f"{artist} {title} {source}")), lambda: ask() == "mixed")
        if found and ask() == "same":
            found = None
        if answers == [None]:
            return found  # not kept: the singers are looked up again next time
        temporary = kept.with_suffix(".tmp")
        temporary.write_text(json.dumps({"key": key, "parts": found}, ensure_ascii=False), encoding="utf-8")
        temporary.replace(kept)
        if found:
            log.info("%s is a duet: %s", folder.name, {v: found.count(v) for v in "fmb"})
        return found
    except Exception:
        log.exception("Duet voices unavailable for %s", folder.name)
        return None
