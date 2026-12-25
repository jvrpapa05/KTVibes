"""Who sings each line of a duet (ktvibes/voices.py); no models needed."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import numpy as np

from ktvibes import stems, voices


class Smooth(unittest.TestCase):
    def test_a_doubtful_line_goes_with_its_neighbours(self):
        self.assertEqual(voices.smooth([.95, .9, .45, .95, .05, .1, .55, .05]), list("ffffmmmm"))

    def test_a_clear_change_of_singer_is_kept(self):
        self.assertEqual(voices.smooth([.98, .98, .02, .98, .98]), list("ffmff"))

    def test_an_answer_in_brackets_is_judged_alone(self):
        self.assertEqual(voices.smooth([.05, .05, .7, .05], [False, False, True, False]), list("mmfm"))

    def test_nothing(self):
        self.assertEqual(voices.smooth([]), [])


class Duet(unittest.TestCase):
    def test_a_man_and_a_woman(self):
        scores = [.95] * 8 + [.05] * 8
        self.assertTrue(voices.is_duet(scores, voices.smooth(scores), True))

    def test_one_singer_or_an_unsure_second_voice_stays_blue(self):
        for scores in ([.95] * 16, [.05] * 16, [.95] * 14 + [.05] * 2, [.95] * 10 + [.4] * 6):
            self.assertFalse(voices.is_duet(scores, voices.smooth(scores), True), scores)

    def test_without_a_second_name_it_takes_more(self):
        scores = [.95] * 8 + [.2] * 8
        split = ["f"] * 8 + ["m"] * 8
        self.assertTrue(voices.is_duet(scores, split, True))
        self.assertFalse(voices.is_duet(scores, split, False))

    def test_credits(self):
        for text in ("Lady Gaga, Bradley Cooper", "P!nk feat. Nate Ruess", "Kamikazee ft. Kyla", "Gracenote x Chito Miranda"):
            self.assertTrue(voices.CREDITS.search(text), text)
        for text in ("Adele Hello", "Maroon 5 Sugar", "LANY ILYSB"):
            self.assertFalse(voices.CREDITS.search(text), text)

    def test_singers(self):
        self.assertEqual(voices.singers("Justin Bieber", "Baby ft. Ludacris"), ["Justin Bieber", "Ludacris"])
        self.assertEqual(voices.singers("Lady Gaga, Bradley Cooper", "Shallow (from A Star Is Born)"), ["Lady Gaga", "Bradley Cooper"])
        self.assertEqual(voices.singers("Gloc-9", "Upuan (feat. Jeazell Grutas)"), ["Gloc-9", "Jeazell Grutas"])
        self.assertEqual(voices.singers("Adele", "Hello"), ["Adele"])

    def test_two_men_are_no_duet_but_an_unknown_singer_may_be(self):
        known = {"Justin Bieber": "male", "Ludacris": "male", "Lady Gaga": "female", "Kamikazee": "", "Kyla": "female"}
        with mock.patch.object(voices, "gender", lambda name, _: known.get(name)):
            for names, answer in ((["Justin Bieber", "Ludacris"], "same"), (["Lady Gaga", "Ludacris"], "mixed"), (["Justin Bieber"], ""),
                                  (["Kamikazee", "Kyla"], ""), (["Justin Bieber", "No answer"], None)):
                self.assertEqual(voices.credited(names, Path("x")), answer, names)

    def test_a_low_woman_beside_a_man(self):
        """Die With A Smile: the fixed limit hears one man, the song's own limit hears both."""
        scores = [.02, .05, .04, .04, .01, .03, .04, .05, .03, .6, .65, .58, .61, .6, .6, .02, .02, .03]
        self.assertFalse(voices.is_duet(scores, voices.smooth(scores), True))
        moved = voices.centred(scores)
        self.assertEqual("".join(voices.smooth(moved)), "m" * 9 + "f" * 6 + "m" * 3)
        self.assertTrue(voices.is_duet(moved, voices.smooth(moved), True))
        one = [.02, .05, .03, .04, .06, .03, .02, .05, .04, .03]  # two men who sound alike: nothing to split
        self.assertEqual(voices.centred(one), one)

    def test_a_singer_is_asked_for_once(self):
        answer = mock.MagicMock()
        answer.__enter__.return_value.read.return_value = b'{"artists": [{"name": "Ludacris", "gender": "male"}]}'
        with tempfile.TemporaryDirectory() as holder, mock.patch.object(voices.time, "sleep"), \
                mock.patch.object(voices.urllib.request, "urlopen", side_effect=[OSError("busy"), answer]) as asked:
            known = Path(holder) / "singers.json"
            self.assertEqual([voices.gender("Ludacris", known) for _ in range(3)], ["male"] * 3)
            self.assertEqual(asked.call_count, 2)

    def test_together(self):
        self.assertTrue(voices.together("m", .95, -8))
        self.assertTrue(voices.together("f", .5, -3))
        self.assertFalse(voices.together("m", .2, -8))
        self.assertFalse(voices.together("m", .95, -30))


class Parts(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        self.folder = Path(holder.name)
        self.lines = [{"t": float(i), "text": "la", "units": [["la", float(i), i + .9]]} for i in range(16)]
        (self.folder / "vocals.opus").write_bytes(b"x")
        patch = mock.patch.object(stems, "path", lambda folder, name: folder / f"{name}.opus")
        patch.start()
        self.addCleanup(patch.stop)
        look_up = mock.patch.object(voices, "gender", return_value="")
        look_up.start()
        self.addCleanup(look_up.stop)

    def test_kept_and_heard_again_when_the_lines_change(self):
        with mock.patch.object(voices, "listen", return_value=["f"] * 16) as listen:
            self.assertEqual(voices.parts(self.folder, self.lines, "A & B"), ["f"] * 16)
            self.assertEqual(voices.parts(self.folder, self.lines, "A & B"), ["f"] * 16)
            self.assertEqual(listen.call_count, 1)
            self.lines[0]["text"] = "oh"
            voices.parts(self.folder, self.lines, "A & B")
            self.assertEqual(listen.call_count, 2)

    def test_a_song_that_is_no_duet_is_remembered(self):
        with mock.patch.object(voices, "listen", return_value=None) as listen:
            self.assertIsNone(voices.parts(self.folder, self.lines, "A"))
            self.assertIsNone(voices.parts(self.folder, self.lines, "A"))
            self.assertEqual(listen.call_count, 1)
        self.assertIsNone(json.loads((self.folder / "voices.json").read_text())["parts"])

    def test_two_men_stay_blue_and_no_answer_is_asked_again(self):
        with mock.patch.object(voices, "listen", return_value=["f"] * 16) as listen, mock.patch.object(voices, "credited", return_value=None) as same:
            self.assertEqual(voices.parts(self.folder, self.lines, "A & B"), ["f"] * 16)
            self.assertFalse((self.folder / "voices.json").exists())
            same.return_value = "same"
            self.assertIsNone(voices.parts(self.folder, self.lines, "A & B"))
            self.assertIsNone(voices.parts(self.folder, self.lines, "A & B"))
            self.assertEqual(listen.call_count, 2)

    def test_a_failure_leaves_the_song_blue(self):
        with mock.patch.object(voices, "listen", side_effect=RuntimeError("no GPU")), self.assertLogs("ktvibes.voices", "ERROR"):
            self.assertIsNone(voices.parts(self.folder, self.lines, "A & B"))

    def test_the_weights_are_there(self):
        with np.load(Path(voices.__file__).with_name("voices.npz")) as kept:
            self.assertEqual(kept["weights"].shape, (2048,))


if __name__ == "__main__":
    unittest.main()
