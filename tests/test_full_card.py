"""A full graphics card must never cost a song its lyric timing (user, 2026-12-25: "Shallow does not match the lyrics real bad")."""
from pathlib import Path
import unittest
from unittest import mock

import torch

from ktvibes import align, heard, separate


class FullCard(unittest.TestCase):
    def test_word_timing_goes_on_on_the_processor(self):
        used = []
        @align.anywhere
        def work(value):
            used.append(align._cpu)
            if not align._cpu:
                raise torch.OutOfMemoryError("full")
            return value
        with self.assertLogs("ktvibes.align", "WARNING"):
            self.assertEqual(work(7), 7)
        self.assertEqual(used, [False, True])
        self.assertFalse(align._cpu)  # the next song tries the card again
        self.assertIsNone(align._model)

    def test_every_use_of_the_aligner_is_covered(self):
        for name in ("align", "free_stamps", "_shift_candidates"):
            self.assertTrue(hasattr(getattr(align, name), "__wrapped__"), name)

    def test_the_lyrics_check_goes_on_on_the_processor(self):
        import whisper
        devices = []
        def load(name, device):
            devices.append(device)
            if device == "cuda":
                raise torch.OutOfMemoryError("full")
            model = mock.Mock()
            model.transcribe.return_value = {"language": "en", "segments": [{"words": [{"word": " hi", "start": 1, "end": 2}]}]}
            return model
        with mock.patch.object(whisper, "load_model", load), mock.patch.object(torch.cuda, "is_available", return_value=True), \
                mock.patch.object(torch.cuda, "empty_cache"), self.assertLogs(heard.log, "WARNING"):
            self.assertEqual(heard._transcribe(Path("x"), ["en"])[0]["words"], [{"w": " hi", "s": 1, "e": 2}])
        self.assertEqual(devices, ["cuda", "cpu"])

    def test_separation_waits_for_the_card(self):
        with mock.patch.object(separate, "_separate", side_effect=[torch.OutOfMemoryError("full"), (5.0, 1.0)]) as work, \
                mock.patch.object(separate.time, "sleep"), mock.patch.object(torch.cuda, "empty_cache"), self.assertLogs(separate.log, "WARNING"):
            self.assertEqual(separate.separate(Path("a"), Path("b")), (5.0, 1.0))
        self.assertEqual(work.call_count, 2)

    def test_a_full_card_does_not_change_the_model(self):
        with mock.patch.multiple(separate, _roformer=None, _roformer_failed=False, ROFORMER="mel_band_roformer_karaoke_aufr33"), \
                mock.patch.object(separate, "_load_roformer", side_effect=torch.OutOfMemoryError("full")):
            with self.assertRaises(torch.OutOfMemoryError):
                separate._model()
            self.assertFalse(separate._roformer_failed)


if __name__ == "__main__":
    unittest.main()
