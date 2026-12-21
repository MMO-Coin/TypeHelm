"""Tests for the same-profile comparisons."""
import csv
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from inspect_builds import compare, verify


class PairedBuildTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.before = Path(folder.name) / "before.csv"
        self.after = Path(folder.name) / "after.csv"

    def test_different_elf_sizes_and_all_three_outcomes(self):
        header = "impl,group,operation,case,cu,bytes\n"
        self.before.write_text(header + "".join(f"typehelm,full,8,{i},80,256\n" for i in range(3)))
        self.after.write_text(header + "".join(f"typehelm,full,8,{i},{cu},512\n" for i, cu in enumerate([72, 80, 82])))
        report = io.StringIO()
        self.assertEqual(compare(self.before, self.after, "good", csv.writer(report), "holdout"), [1, 1, 1, -2])
        self.assertEqual(report.getvalue().strip(), "holdout,good,full,8,2,80,82,2")

    def test_headerless_failures_keep_first_result_and_error_code(self):
        row = "swap,42,wrong_pda,Custom(2006),500\n"
        self.before.write_text(row)
        self.after.write_text(row.replace("500", "430"))
        self.assertEqual(compare(self.before, self.after, "failure"), [1, 0, 0, -70])
        for wrong in [row.replace("2006", "2005"), row.replace("42", "43"), row * 2, ""]:
            self.after.write_text(wrong)
            with self.assertRaises(ValueError):
                compare(self.before, self.after, "failure")

    def test_operation_deltas_use_the_correct_column(self):
        for lane, key, content in [
            ("signed", "swap", "header\ntypehelm,swap,42,254,100,99,500,6200\n"),
            ("failure", "wrong_pda", "swap,42,wrong_pda,Custom(2006),500\n"),
            ("good", "8", "header\ntypehelm,full,8,123,500,512\n"),
            ("bad", "7", "header\ntypehelm,Custom(5101),7,38,500,512\n"),
        ]:
            self.before.write_text(content)
            self.after.write_text(content.replace("500", "510"))
            groups = {}
            compare(self.before, self.after, lane, by_operation=groups)
            self.assertEqual(groups, {key: [10]})

    def test_missing_measurements_and_hash_mismatch(self):
        self.before.write_text("header\n")
        self.after.write_text("header\n")
        with self.assertRaisesRegex(ValueError, "Missing measurements"):
            compare(self.before, self.after, "bad")
        with self.assertRaisesRegex(ValueError, "Unexpected input"):
            verify(self.before, "0" * 64)


if __name__ == "__main__":
    unittest.main()
