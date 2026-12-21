"""Small checks for the report's ranking and pairing rules."""
from pathlib import Path
import tempfile
import unittest

from report import COMPILERS, measurements, stats
from harness import replace
from optimize import verify_outcomes
from liquidation import REJECT, collect


class ReportTests(unittest.TestCase):
    def test_liquidation_checks_payout_and_all_nine_rejections(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            inputs = [("liquidate", 42, 100, 200, 500, 401)]
            good = folder / "checked.ok.csv"
            bad = folder / "checked.fail.csv"
            valid = "header\nchecked,liquidate,42,255,100,105,3200,8704\n"
            failed = "".join(f"liquidate,42,{case},{'UnbalancedInstruction' if case == 'second' else 'Custom(1)'},600\n"
                             for case in REJECT)
            good.write_text(valid)
            bad.write_text(failed)
            values, _, _ = collect(inputs, "checked", folder)
            self.assertEqual(values["rejected"], [600] * 9)
            good.write_text(valid.replace(",105,", ",106,"))
            with self.assertRaisesRegex(ValueError, "unexpected payout"):
                collect(inputs, "checked", folder)
            good.write_text(valid)
            bad.write_text(failed.replace("overclose", "healthy"))
            with self.assertRaisesRegex(ValueError, "unpaired rejection"):
                collect(inputs, "checked", folder)

    def test_opt_in_builds_must_keep_results_and_rejections(self):
        with tempfile.TemporaryDirectory() as directory:
            before, after = (Path(directory) / name for name in ("before", "after"))
            for lane, row, changed in [
                ("failure", "swap,42,wrong_pda,Custom(2006),500", "Custom(2006)"),
                ("bad", "typehelm,Custom(5101),4,0,500,6200", "Custom(5101)"),
                ("signed", "typehelm,swap,42,254,100,99,500,6200", "99"),
            ]:
                before.write_text(row)
                faster = row.replace("500", "400").replace("6200", "5800")
                after.write_text(faster)
                verify_outcomes(before, after, lane)
                after.write_text(faster.replace(changed, "0"))
                with self.assertRaisesRegex(ValueError, "output changed"):
                    verify_outcomes(before, after, lane)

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
