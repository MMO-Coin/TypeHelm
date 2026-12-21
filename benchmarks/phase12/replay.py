"""Replay the published samples and a deterministic second sample."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

COMPILERS = ("rootbit", "lean", "rattlec", "typehelm")
ACTIONS = ("swap", "stake", "repay", "fill")
SEEDS = (350035, 350036, 600034)


def digest(file):
    return sha256(Path(file).read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def hashes():
    return {name: {op: digest(f"bin/{name}/{op}.so") for op in ("full", *ACTIONS)}
            for name in (*COMPILERS, "npm053")}


def seeds(binaries):
    # Derive one holdout after freezing all four implementations.
    key = json.dumps(binaries, sort_keys=True, separators=(",", ":")).encode()
    return {"reference": SEEDS, "holdout": tuple(
        int.from_bytes(sha256(key + bytes([i])).digest()[:4], "big") for i in range(3))}


def fixtures(folder, sample):
    sys.path.insert(0, str(Path("rootbit/integrated").resolve()))
    from stress import generate
    good, bad, signed = sample
    for script, args, name in [
        ("full.py", ["--joint", good], "full.csv"),
        ("reject35.py", [folder / "full.csv", bad], "bad.csv"),
    ]:
        with (folder / name).open("w") as out:
            subprocess.run([sys.executable, f"rootbit/compare/{script}", "vectors", *map(str, args)],
                           stdout=out, check=True)
    with (folder / "cases.csv").open("w") as out:
        print("action,seed,amount,x,y,v", file=out)
        for row in generate(signed, 10000):
            print(*row, sep=",", file=out)


def baseline(folder, runner):
    # Reproduce the original failure on one valid case without scoring it.
    check = folder / "npm"
    (check / "bin").mkdir(parents=True)
    (check / "bin/typehelm").symlink_to(Path("bin/npm053").resolve())
    with (folder / "full.csv").open() as source:
        (check / "full.csv").write_text(next(source))
    result = subprocess.run([runner, "--full", "typehelm"], cwd=check, capture_output=True, text=True)
    require(result.returncode and "Access violation writing" in result.stderr,
            "0.53.0 no longer reproduces the expected execution failure")


def measure(folder, release, name):
    for lane, flags in [("good", []), ("bad", ["--reject"])]:
        with (folder / f"{name}.{lane}.csv").open("w") as out:
            subprocess.run([release / "phase12", "--full", name, *flags], cwd=folder,
                           stdout=out, check=True)
    with (folder / f"{name}.signed.csv").open("w") as out, (folder / f"{name}.failure.csv").open("w") as err:
        subprocess.run([release / "examples/settlement12", name], cwd=folder,
                       env=dict(os.environ, ROOTBIT_CASES="cases.csv"), stdout=out, stderr=err, check=True)


def main(release):
    binaries = hashes()
    for label, sample in seeds(binaries).items():
        folder = Path(label)
        folder.mkdir()
        (folder / "bin").symlink_to(Path("bin").resolve())
        fixtures(folder, sample)
        if label == "reference":
            baseline(folder, release / "phase12")
        print(label, sample, flush=True)
        with ThreadPoolExecutor(max_workers=4) as pool:
            jobs = [pool.submit(measure, folder, release, name) for name in COMPILERS]
            for job in jobs:
                job.result()
        require(binaries == hashes(), "binary changed during replay")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
