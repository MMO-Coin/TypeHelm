"""Small checks for the report's ranking and pairing rules."""
from pathlib import Path
import tempfile
import unittest

from report import COMPILERS, measurements, stats
from harness import replace


class ReportTests(unittest.TestCase):
    def test_lower_is_better_and_ties_are_separate(self):
        self.assertEqual(stats([2, 5, 3, 4], [1, 2, 3, 5]), [4, 3.5, 3.5, 5, 5, 2, 1, 1])

    def test_nearest_rank_and_equal_lengths(self):
        self.assertEqual(stats(range(1, 21), range(1, 21))[3], 19)
        with self.assertRaises(ValueError):
            stats([1, 2], [1])

    def test_changed_upstream_adapters_fail_closed(self):
        for source in ("", "tag tag"):
            with self.assertRaises(ValueError):
                replace(source, "tag", "new")

    def test_wrong_seed_and_partial_results(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            for broken in (False, True):
                for name in COMPILERS:
                    seed = 42 if broken and name == "lean" else 41
                    (folder / f"{name}.signed.csv").write_text(
                        f"header\n{name},swap,{seed},254,500,10,1200,8000\n")
                with self.assertRaisesRegex(ValueError, "unpaired settlement" if broken else "missing samples"):
                    measurements(folder, "signed", {})


if __name__ == "__main__":
    unittest.main()
