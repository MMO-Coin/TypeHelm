import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { IdlCoder, type CoderIdl, type IdlTypeSpec, type IdlTypeDefSpec, type IdlFieldsSpec } from "../idl-coder.js";
import { base58 } from "../keys.js";

export interface FuzzOptions {
  seed: number;
  runs: number;
}

/** A reproducible stream for test values only. Separate streams keep scenario inputs independent of the IDL. */
export function randomWords(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let v = Math.imul(state ^ (state >>> 15), state | 1);
    v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
    return (v ^ (v >>> 14)) >>> 0;
  };
}

function generator(idl: CoderIdl, seed: number) {
  const defs = new Map((idl.types as IdlTypeDefSpec[] | undefined)?.map((d) => [d.name, d]));
  const next = randomWords(seed);
  return (ix: CoderIdl["instructions"][number], run: number) => {
    let remaining = 4096;
    function fields(list: IdlFieldsSpec = [], depth: number): Record<string, unknown> {
      return Object.fromEntries(list.map((f, i) => (typeof f === "object" && "name" in f ? [f.name, value(f.type, depth)] : [String(i), value(f, depth)])));
    }
    function value(t: IdlTypeSpec, depth: number): unknown {
      if (--remaining < 0 || depth > 24) throw Error("Input exceeds the 4096-value or 24-level generation limit.");
      if (typeof t === "string") {
        if (t === "bool") return run < 2 ? !!run : !!(next() & 1);
        if (t === "f32" || t === "f64") {
          const sample = [0, -0, 1, -1][run] ?? (next() | 0) / 65536;
          return t === "f32" ? Math.fround(sample) : sample;
        }
        if (t === "pubkey") return base58(Uint8Array.from({ length: 32 }, () => next() & 255));
        if (t === "string") return ["", "TypeHelm", "λ🌱"][run] ?? next().toString(36);
        if (t === "bytes") return Buffer.from(Array.from({ length: next() % 9 }, () => next() & 255));
        if (/^[iu](8|16|32|64|128|256)$/.test(t)) {
          const bits = Number(t.slice(1)),
            signed = t[0] === "i";
          const limit = 1n << BigInt(signed ? bits - 1 : bits);
          let n = [0n, limit - 1n, signed ? -limit : 1n, signed ? -1n : limit - 2n][run];
          if (n === undefined) {
            n = 0n;
            for (let i = 0; i < bits; i += 32) n = (n << 32n) | BigInt(next());
            n = signed ? BigInt.asIntN(bits, n) : BigInt.asUintN(bits, n);
          }
          return bits <= 32 ? Number(n) : n;
        }
      } else if ("option" in t) return (run < 2 ? run : next() & 1) ? value(t.option, depth + 1) : null;
      else if ("vec" in t || "array" in t) {
        const [inner, length] = "array" in t ? t.array : [t.vec, run === 0 ? 0 : 1 + (next() % 5)];
        if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > remaining)
          throw Error("Unsupported or oversized array length.");
        return Array.from({ length }, () => value(inner, depth + 1));
      } else if ("defined" in t) {
        const d = defs.get(t.defined.name)?.type;
        if (d?.kind === "type") return value(d.alias, depth + 1);
        if (d?.kind === "struct") return fields(d.fields, depth + 1);
        if (d?.kind === "enum" && d.variants.length) {
          const variant = d.variants[run % d.variants.length];
          return { [variant.name]: fields(variant.fields, depth + 1) };
        }
      }
      throw Error("No input generator for " + JSON.stringify(t));
    }
    return Object.fromEntries(ix.args.map((a) => [a.name, value(a.type as IdlTypeSpec, 0)]));
  };
}

export function fuzzIdl(idl: CoderIdl, { seed, runs }: FuzzOptions) {
  if (!idl.instructions.length) throw Error("No IDL instructions to test.");
  const coder = new IdlCoder(idl, { strict: true });
  const generate = generator(idl, seed);
  const fingerprint = createHash("sha256");
  let cases = 0;
  const instructions = idl.instructions.map((ix) => {
    const count = ix.args.length ? runs : 1;
    for (let run = 0; run < count; run++) {
      try {
        const input = generate(ix, run);
        const encoded = coder.encodeInstruction(ix.name, input);
        const decoded = coder.decodeInstruction(ix.name, encoded);
        if (!isDeepStrictEqual(input, decoded) || !encoded.equals(coder.encodeInstruction(ix.name, decoded)))
          throw Error("Instruction round trip changed the input or bytes.");
        fingerprint.update(JSON.stringify([ix.name, encoded.length])).update(encoded);
        cases++;
      } catch (e) {
        throw Error(ix.name + " case " + (run + 1) + " (seed " + seed + "): " + (e instanceof Error ? e.message : String(e)));
      }
    }
    return { name: ix.name, cases: count };
  });
  return { cases, instructions, sha256: fingerprint.digest("hex") };
}
