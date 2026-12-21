"""Check pairing before summarizing any VM measurements. No third-party modules."""
from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
from statistics import median

from replay import ACTIONS, COMPILERS, digest, hashes, require, seeds

FAILURES = ("slippage", "second", "wrong_pda", "wrong_mint", "wrong_owner", "unsigned", "zero")
OPERATIONS = tuple(map(str, range(1, 15)))


def stats(values, typehelm):
    ordered = sorted(values)
    n = len(ordered)
    pairs = Counter((x > y) - (x < y) for x, y in zip(typehelm, values, strict=True))
    return [n, round(sum(ordered) / n, 6), median(ordered), ordered[(95*n-1)//100],
            ordered[-1], pairs[-1], pairs[0], pairs[1]]


def verify_reference(binaries):
    root = Path("rootbit/compare")
    finance = json.loads((root / "range35.json").read_text())
    signed = json.loads((root / "signed34.json").read_text())
    inputs = dict(finance["inputs"], **{"cases.csv": signed["inputs_sha256"]})
    for file, expected in inputs.items():
        require(digest(Path("reference") / file) == expected, file)
    for name in ["rootbit", "lean"]:
        expected = finance["accepted"][name]
        require(binaries[name]["full"] == expected["elf"], name + " finance ELF")
        require(digest(f"reference/{name}.good.csv") == expected["results"], name + " finance results")
        for action in ACTIONS:
            require(binaries[name][action] == signed["program_sha256"][name][action], action)
    for action in ACTIONS:
        require(binaries["typehelm"][action] == binaries["npm053"][action], action)
    for op in (*ACTIONS, "full"):
        require(digest(f"docker/{op}.so") == binaries["typehelm"][op], op)
    return signed["aggregate"]["metrics"]


def rows(file):
    with file.open() as source:
        yield from csv.reader(source)


def measurements(folder, lane, errors):
    finance = lane in ("good", "bad")
    rejected = lane in ("bad", "failure")
    groups = OPERATIONS if finance else FAILURES if rejected else ACTIONS
    data = {key: defaultdict(list) for key in groups}
    readers = [rows(folder / f"{name}.{lane}.csv") for name in COMPILERS]
    if lane != "failure":
        for reader in readers:
            next(reader)
    count = 0
    for results in zip(*readers, strict=True):
        first = results[0]
        if finance:
            group = first[2]
            require((group, int(first[3])) == (str(count // 10000 + 1), count % 10000), "finance order")
        else:
            group = first[2] if rejected else first[1]
            idx = count // len(FAILURES) if rejected else count
            require(first[0 if rejected else 1] == ACTIONS[idx // 10000], "signed order")
            if rejected:
                require(group == FAILURES[count % len(FAILURES)], "failure order")
        for name, row in zip(COMPILERS, results, strict=True):
            if lane == "failure":
                require(row[:3] == first[:3], "unpaired failure")
                require((row[3] == "UnbalancedInstruction") == (group == "second"), "second CPI")
                errors[name][group + "/" + row[3]] += 1
            else:
                require(row[0] == name, "unexpected implementation")
                if finance:
                    require(row[2:4] == first[2:4], "unpaired operation")
                    if rejected:
                        errors[name]["finance/" + row[1]] += 1
                else:
                    require(row[1:6] == first[1:6], "unpaired settlement")
            cu = int(row[-1 if lane == "failure" else -2])
            require(0 < cu < 200000, "unexpected CU or exhausted budget")
            data[group][name].append(cu)
        count += 1
    size = 40000 if lane == "failure" else 10000
    require(count == len(groups) * size, "missing samples")
    for values in data.values():
        require(all(len(values[name]) == size for name in COMPILERS), "incomplete group")
    data["all"] = {name: [x for key in groups for x in data[key][name]] for name in COMPILERS}
    return data


def main():
    binaries = hashes()
    published = verify_reference(binaries)
    result = {"elfSha256": binaries, "samples": {}}
    with open("scores.csv", "w", newline="") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["sample", "lane", "operation", "compiler", "elf_bytes", "cases",
                         "mean_cu", "median_cu", "p95_cu", "max_cu", "typehelm_wins",
                         "ties", "typehelm_losses"])
        for label, sample in seeds(binaries).items():
            folder = Path(label)
            errors = {name: Counter() for name in COMPILERS}
            result["samples"][label] = {
                "seeds": sample,
                "sha256": {f.name: digest(f) for f in sorted(folder.glob("*.csv"))},
                "rejectionCategories": errors,
            }
            for lane in ("signed", "good", "failure", "bad"):
                for key, values in measurements(folder, lane, errors).items():
                    for name in COMPILERS:
                        metrics = stats(values[name], values["typehelm"])
                        if label == "reference" and lane == "signed" and key == "all" and name in ("rootbit", "lean"):
                            require(metrics[1] == published[name]["mean"], name + " signed mean")
                        ops = ("full",) if lane in ("good", "bad") else (key,) if key in ACTIONS else ACTIONS
                        size = sum(Path(f"bin/{name}/{op}.so").stat().st_size for op in ops)
                        writer.writerow([label, lane, key, name, size, *metrics])
                        if key == "all":
                            print(label, lane, name, metrics)
    result["scoresSha256"] = digest("scores.csv")
    Path("results.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
