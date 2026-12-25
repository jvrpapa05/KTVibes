"""No song goes on stage with lyrics that don't match (user, 2026-12-25)."""
import asyncio
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from ktvibes import heard, worker


class Gate(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        self.folder = Path(holder.name)

    def timed(self, **values):
        (self.folder / "timed.json").write_text(json.dumps({"heard": {"heard": 30, "agree": .95}, "on_time": [28, 30], "lines": [], **values}))

    def test_mistimed(self):
        self.assertTrue(heard.mistimed([0, 22]))
        self.assertTrue(heard.mistimed([6, 10]))
        self.assertFalse(heard.mistimed([16, 24]))
        for fine in ([21, 23], [8, 11], [2, 7], None, []):
            self.assertFalse(heard.mistimed(fine), fine)

    def test_only_lyrics_that_match_go_on_stage(self):
        with mock.patch.object(worker, "vote_verdict", return_value=None):
            for values, wrong in (({}, False), ({"on_time": [3, 22]}, True), ({"heard": {"heard": 47, "agree": .1}, "on_time": [6, 18]}, True),
                                  ({"heard": {"heard": 47, "agree": .1}, "on_time": [0, 0]}, True),
                                  ({"heard": {"heard": 22, "agree": .41}, "on_time": [8, 8]}, False),
                                  ({"heard": None, "on_time": None}, False)):
                self.timed(**values)
                self.assertEqual(worker.wrong_lyrics(self.folder, {}), wrong, values)

    def test_a_song_heard_on_time_is_offered_whatever_its_start_looks_like(self):
        from ktvibes import main
        folder = self.folder / "song"
        folder.mkdir()
        (folder / "meta.json").write_text(json.dumps({"duration": 221, "lyrics_duration": 216}))
        for on, offered in (([22, 22], True), ([12, 22], False), (None, False)):
            (folder / "timed.json").write_text(json.dumps({"heard": {"heard": 35, "agree": .9}, "on_time": on, "entry_error": 5.0, "lines": [{"t": 1, "text": "la"}]}))
            with mock.patch.object(main, "CACHE", self.folder):
                self.assertEqual(main.lines_up("song"), offered, on)

    def test_the_rooms_votes_come_first(self):
        self.timed(on_time=[3, 22])
        with mock.patch.object(worker, "vote_verdict", return_value="confirmed"):
            self.assertFalse(worker.wrong_lyrics(self.folder, {}))

    def test_a_partly_mistimed_song_gets_a_second_try(self):
        self.assertTrue(heard.doubtful([16, 24]))
        self.assertTrue(heard.doubtful([0, 22]))
        for fine in ([21, 23], [2, 7], None):
            self.assertFalse(heard.doubtful(fine), fine)

    def test_votes_about_the_old_timing_no_longer_count(self):
        import hashlib
        (self.folder / "lyrics.lrc").write_text("[00:01.00]la")
        meta = {"lyrics_votes": [{"lyrics": hashlib.sha256(b"[00:01.00]la").hexdigest()[:16], "up": 0, "down": 2}]}
        self.assertEqual(worker.vote_verdict(self.folder, meta), "flagged")
        worker.old_votes(meta, "[00:01.00]la")
        self.assertIsNone(worker.vote_verdict(self.folder, meta))
        self.assertEqual(meta["lyrics_votes"][0]["down"], 2)

    def test_a_mistimed_song_is_timed_without_its_stamps(self):
        self.timed(on_time=[3, 22], entry_error=0.1)
        new = [{"t": 1.0, "text": "la"}]
        def again(folder, *args):
            (folder / "timed.json").write_text(json.dumps({"heard": {"heard": 30, "agree": .95}, "on_time": [20, 22], "lines": new}))
            return new
        async def none(*a, **k):
            return []
        with mock.patch.object(worker.lyrics, "candidates", none), mock.patch.object(worker.lyrics, "lrclib", side_effect=OSError), \
                mock.patch.object(worker, "timed_lyrics", side_effect=again) as timing, mock.patch.object(worker, "vote_verdict", return_value=None), \
                mock.patch.object(worker.stems, "path", return_value=self.folder / "vocals.opus"):
            found = asyncio.run(worker.better_timing(self.folder, "[00:01.00]la", ["A", "B"], 200, {}))
        self.assertEqual(found, ("[00:01.00]la", new))
        self.assertTrue(timing.call_args.args[-1])
        self.assertEqual(json.loads((self.folder / "timed.json").read_text())["on_time"], [20, 22])


if __name__ == "__main__":
    unittest.main()
