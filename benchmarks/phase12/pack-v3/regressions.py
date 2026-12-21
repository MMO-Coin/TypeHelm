"""Compare every raw and liquidation replay with the settlement profile."""
import csv
import json
from hashlib import sha256
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verified(folder, name, hashes):
    path = folder / name
    require(sha256(path.read_bytes()).hexdigest() == hashes[name], f"unexpected digest for {path}")
    return path


def compare(old, new, index, count, header):
    faster = tied = slower = 0
    delta = 0
    with old.open() as left, new.open() as right:
        a, b = csv.reader(left), csv.reader(right)
        if header:
            require(next(a) == next(b), f"headers differ for {new}")
        for x, y in zip(a, b, strict=True):
            require(x[:index] == y[:index], f"case or result differs for {new}")
            diff = int(y[index]) - int(x[index])
            faster += diff < 0
            tied += diff == 0
            slower += diff > 0
            delta += diff
    require(faster + tied + slower == count, f"incomplete replay for {new}")
    return count, faster, tied, slower, round(delta / count, 6)


def main(old_raw, raw, old_liq, liq, tagged):
    phases = [HERE.parent / "settle-v3", HERE]
    raw_hashes = [json.loads((phase / "raw.json").read_text()) for phase in phases]
    liq_hashes = [json.loads((phase / "liquidation.json").read_text())["hashes"] for phase in phases]
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["profile", "sample", "lane", "calls", "faster", "tied", "slower", "mean_delta_cu"])
    total = slower = 0
    with (tagged / "changes.csv").open() as f:
        for row in csv.DictReader(f):
            total += sum(int(row[k]) for k in ("faster", "tied", "slower"))
            slower += int(row["slower"])
    require(total == 2400000, "incomplete tagged comparison")
    for profile in ("checked", "compact"):
        for sample in ("reference", "holdout"):
            for lane in ("good", "bad"):
                name = f"{profile}/{sample}/rawhelm.{lane}.csv"
                files = [verified(folder, name, h) for folder, h in zip((old_raw, raw), raw_hashes, strict=True)]
                values = compare(*files, -2, 140000, True)
                slower += values[3]
                writer.writerow([profile, sample, lane, *values])
        for lane, index, count in (("ok", -2, 10000), ("fail", -1, 90000)):
            name = f"{profile}.{lane}.csv"
            files = [verified(folder, name, h) for folder, h in zip((old_liq, liq), liq_hashes, strict=True)]
            values = compare(*files, index, count, lane == "ok")
            slower += values[3]
            writer.writerow([profile, "liquidation", lane, *values])
    require(slower == 0, f"{slower} calls used more compute than the previous profile")


if __name__ == "__main__":
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
