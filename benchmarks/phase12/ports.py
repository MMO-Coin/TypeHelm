"""Build equivalent rattlec inputs from the pinned Rootbit workload."""
import re
from pathlib import Path
from shutil import copyfile

HERE = Path(__file__).resolve().parent
QUOTES = {
    "swap": "let q = y * (n * 997) / (x * 1000 + n * 997); let updated = v + n * 3 / 1000;",
    "stake": "let q = n * v / x; let updated = v + q;",
    "repay": "if n > v { return 4; } let q = n * y / v; let updated = v - n;",
    "fill": "if n % 10 != 0 || n / 10 > v { return 4; } let q = n / 10; let updated = v - q;",
}


def generate(src, rattle):
    # Only the pinned arithmetic body is shared. Account access, checked
    # wide division and serialization use rattlec's own primitives.
    text = (src / "full.ts").read_text()
    body = text.split("):void {\n", 1)[1].split("  cell.status=", 1)[0]
    body = re.sub(r"(\d)n\b", r"\1", body)
    body = body.replace("===", "==").replace("!==", "!=")
    body = body.replace("let ", "let mut ").replace("const ", "let ")
    body = body.replace("mulDivCeil(", "ceil_ratio(").replace("mulDiv(", "floor_ratio(")
    body = re.sub(r'require\((.*),"domain"\);', r'if !(\1) { return 1; }', body)
    inputs = [f"let v_{k} = load_u64(data + {i*8});" for i, k in enumerate("op a b c d e f g h i".split())]
    outputs = [f"store_u64(cell + ACC_DATA + {i*8}, res_{k});" for i, k in enumerate("status p q r s t".split())]
    program = (HERE / "finance.rt").read_text()
    program = program.replace("// INPUTS", "\n    ".join(inputs)).replace("// FORMULAS", body)
    (src / "full.rt").write_text(program.replace("// OUTPUTS", "\n    ".join(outputs)))
    copyfile(rattle / "lib/cpi.rt", src / "cpi.rt")
    template = (HERE / "settle.rt").read_text()
    for op, quote in QUOTES.items():
        (src / f"{op}.rt").write_text(template.replace("// QUOTE", quote))
