"""Compare successful raw calls by input width, keeping fixture IDs paired."""
import csv
import sys
from collections import defaultdict
from itertools import zip_longest
from pathlib import Path

OPERATIONS = {"2": "claim", "5": "deposit", "6": "withdraw"}


def compare(work, raw, sample):
    groups = defaultdict(list)
    with (work / sample / "full.csv").open() as inputs, (
        work / sample / "rootbit.good.csv"
    ).open() as peer, (raw / "compact" / sample / "rawhelm.good.csv").open() as current:
        for args, old, new in zip_longest(csv.reader(inputs), csv.DictReader(peer), csv.DictReader(current)):
            if args is None or old is None or new is None:
                raise ValueError("Replay lengths differ")
            case, op = args[:2]
            if any((r["case"], r["operation"]) != (case, op) for r in (old, new)):
                raise ValueError(f"Misaligned case {sample} {op} {case}")
            if op not in OPERATIONS:
                continue
            # Ignore slippage thresholds. Classify only the factors and
            # denominators used by the program to calculate the result.
            values = list(map(int, args[2:7 if op == "5" else 6]))
            width = max(values).bit_length()
            group = "1-32" if width <= 32 else "33-48" if width <= 48 else "49-63" if width <= 63 else "64"
            groups[op, group].append((int(new["cu"]), int(old["cu"])))
    for op in OPERATIONS:
        for group in ["1-32", "33-48", "49-63", "64"]:
            pairs = groups.get((op, group))
            if not pairs:
                continue
            n = len(pairs)
            wins = sum(x < y for x, y in pairs)
            ties = sum(x == y for x, y in pairs)
            yield [sample, OPERATIONS[op], group, n, round(sum(x for x, _ in pairs) / n, 6),
                   round(sum(y for _, y in pairs) / n, 6), wins, ties, n - wins - ties]


if __name__ == "__main__":
    work, raw = map(Path, sys.argv[1:])
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["sample", "operation", "max_input_bits", "calls", "typehelm", "rootbit", "wins", "ties", "losses"])
    for sample in ["reference", "holdout"]:
        writer.writerows(compare(work, raw, sample))
