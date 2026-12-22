import ts from "typescript";
import { check, type Assembler } from "./assembler.js";
import type { Accounts } from "./accounts.js";
import { CALL, EXIT, IMM, MOV, type Instruction } from "./isa.js";

export function location(node: ts.Node, statement = false) {
  if (statement) while (node.parent && !ts.isStatement(node)) node = node.parent;
  const file = node.getSourceFile();
  return file.fileName.split("/").pop() + ":" + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
}

// Restrict derived signers to immutable address/literal seeds. Match the
// runtime's canonical bump search and reuse the same descriptors for CPI.
export function seedList(node: ts.Expression) {
  check(ts.isArrayLiteralExpression(node) && node.elements.length <= 15);
  return node.elements.map((e) => {
    if (ts.isStringLiteral(e)) {
      const bytes = Buffer.from(e.text);
      check(bytes.length > 0 && bytes.length <= 32);
      return { bytes };
    }
    check(ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.name.text === "key");
    return { account: e.expression.text };
  });
}

export function findBump(a: Assembler, ac: Accounts, call: ts.CallExpression, cacheOutput = false, fold = false) {
  const seeds = seedList(call.arguments[0]);
  const { ins, ptr, constant, reserve, fail, code } = a;
  const bump = reserve(),
    out = reserve(32),
    ignored = reserve();
  const parts = reserve((seeds.length + 3) * 16);
  function slice(i: number, len: number, reg = 1) {
    ins(0x7b, 10, reg, 0, parts + i * 16);
    ins(0x7a, 10, 0, len, parts + i * 16 + 8);
  }
  function literalSeed(i: number, bytes: Buffer) {
    const address = constant(bytes);
    if (fold) {
      ins(0x7a, 10, 0, address, parts + i * 16);
      ins(0x7a, 10, 0, bytes.length, parts + i * 16 + 8);
    } else {
      ins(IMM, 1, 0, address);
      slice(i, bytes.length);
    }
  }
  for (const [i, s] of seeds.entries()) {
    if (s.bytes) {
      literalSeed(i, s.bytes);
    } else {
      const account = ac.named(s.account);
      if (ac.pack && ac.bias === 8 && !account.index) {
        slice(i, 32, 6);
        continue;
      }
      ac.record(account, 1);
      ptr(1, 1, 8 - ac.bias);
      slice(i, 32);
    }
  }
  ptr(1, 10, bump);
  slice(seeds.length, 1);
  ins(0x7b, 10, 8, 0, parts + (seeds.length + 1) * 16);
  ins(0x7a, 10, 0, 32, parts + (seeds.length + 1) * 16 + 8);
  literalSeed(seeds.length + 2, Buffer.from("ProgramDerivedAddress"));
  // Once the only search has captured the program id in its seed list,
  // r8 can hold the same output pointer across every bump attempt.
  if (cacheOutput) ptr(8, 10, out);
  ins(IMM, 9, 0, 255);
  const loop = code.length;
  ins(0x7b, 10, 9, 0, bump);
  ptr(1, 10, parts);
  ins(IMM, 2, 0, seeds.length + 3);
  if (cacheOutput) ptr(3, 8, 0);
  else ptr(3, 10, out);
  ins(CALL, 0, 0, 0x11f49d86); // sol_sha256
  ins(IMM, 1);
  if (cacheOutput) ptr(2, 8, 0);
  else ptr(2, 10, out);
  ptr(3, 10, ignored);
  ins(CALL, 0, 0, 2854619082 | 0); // sol_curve_validate_point
  const found = ins(0x55, 0);
  ins(0x07, 9, 0, -1);
  ins(0x55, 9).target = loop;
  fail(ins(0x15, 9), 2006, "no program address for these seeds (" + location(call, true) + ")");
  a.bind(found);
  return { seeds, parts, out };
}
export type Derived = ReturnType<typeof findBump>;

export interface TransferFrame {
  program: string;
  accounts: string[];
  data: number;
  metas: number;
  infos: number;
  ix: number;
  serializers?: Instruction[];
}

// One SolAccountInfo per meta, in instruction order, just like ts_invoke.
// Pointers always reference the loader's records, even for repeated metas.
export function transfer(
  a: Assembler,
  ac: Accounts,
  call: ts.CallExpression,
  derived: Map<string, Derived>,
  amount: (node: ts.Expression) => void,
  cache?: { frame?: TransferFrame },
  dispatch = false,
  tail = false,
  serializers?: (() => void)[],
  fold = false,
  scale = false,
) {
  const { ins, ptr, reserve, bind } = a;
  const target = call.expression;
  check(ts.isPropertyAccessExpression(target) && target.name.text === "transfer" && ts.isIdentifier(target.expression));
  const program = ac.named(target.expression.text);
  const token = program.kind.kind === "tokenProgram";
  check(token || program.kind.kind === "system");
  const n = token ? 3 : 2;
  const args = call.arguments;
  check(args.length === n + 1 || args.length === n + 2);
  // Only a preceding call to the same program in this straight-line
  // scope can initialize the descriptor. Callees receive no pointer to
  // the caller's metadata. Refresh the amount and data lengths on each call.
  const prior = cache?.frame?.program === program.name ? cache.frame : undefined;
  const frame: TransferFrame = prior ?? {
    program: program.name,
    accounts: new Array<string>(n),
    data: reserve(16),
    metas: reserve(n * 16),
    infos: reserve(n * 56),
    ix: reserve(40),
  };
  const { data, metas, infos, ix } = frame;
  if (cache) cache.frame = frame;
  amount(args[n]);
  if (!prior) ins(0x7a, 10, 0, token ? 3 : 2, data);
  ins(0x7b, 10, 0, 0, data + (token ? 1 : 4));
  const prepared = !!(scale && serializers && token && cache);
  if (serializers && token && cache) {
    // One serializer per caller frame. Pass the three live record keys in
    // r1..r3 and the caller's stack base in r4. The helper never uses
    // its own r10 for data the following syscall will need.
    if (!frame.serializers) {
      const calls: Instruction[] = [];
      frame.serializers = calls;
      serializers.push(() => {
        bind(...calls);
        for (let i = 0; i < 3; i++) {
          const key = i + 1;
          const info = infos + i * 56;
          ins(0x79, 5, key, 0, 72);
          ins(0x7b, 4, 5, 0, info + 16);
          ins(0x61, 5, key, 0, -7);
          ins(0x7b, 4, 5, 0, info + 48);
          ins(0x7b, 4, key, 0, metas + i * 16);
          ins(0x7b, 4, key, 0, info);
          for (const [field, delta] of [
            [32, 32],
            [8, 32],
            [24, 16],
          ]) {
            ins(0x07, key, 0, delta);
            ins(0x7b, 4, key, 0, info + field);
          }
        }
        if (prepared) {
          // Return the account array and count to every call site.
          // r4 still holds the caller's frame, even for signed transfers.
          ptr(2, 4, infos);
          ins(IMM, 3, 0, n);
        }
        ins(EXIT);
      });
    }
    for (let i = 0; i < n; i++) {
      const e = args[i];
      check(ts.isIdentifier(e));
      ac.record(ac.named(e.text), i + 1);
      if (!prior) {
        ins(0x7a, 10, 0, i === 2 ? 256 : 1, metas + i * 16 + 8);
        ins(0x7a, 10, 0, 0, infos + i * 56 + 40);
      }
    }
    ins(MOV, 4, 10);
    frame.serializers.push(ins(CALL, 0, 1));
  } else
    for (let i = 0; i < n; i++) {
      const e = args[i];
      check(ts.isIdentifier(e));
      ac.record(ac.named(e.text), cache ? 2 : 1);
      const info = infos + i * 56,
        meta = metas + i * 16;
      if (cache) {
        ins(0x79, 1, 2, 0, 80 - ac.bias);
        ins(0x7b, 10, 1, 0, info + 16);
        // The loader keeps the record address and privileges stable. Only
        // reuse pointers in the same meta position, never the balance or size.
        if (dispatch && prior && prior.accounts[i] === e.text) continue;
        frame.accounts[i] = e.text;
        ins(0x61, 1, 2, 0, 1 - ac.bias);
        ins(0x7b, 10, 1, 0, info + 48);
      }
      ptr(2, cache ? 2 : 1, 8 - ac.bias);
      ins(0x7b, 10, 2, 0, meta);
      if (!prior) ins(0x7a, 10, 0, token ? (i === 2 ? 256 : 1) : i === 0 ? 257 : 1, meta + 8);
      ins(0x7b, 10, 2, 0, info);
      for (const [field, offset] of [
        [32, 32], // key to owner
        [8, 32], // owner to lamports
        [24, 16], // lamports to data
      ]) {
        ptr(2, 2, offset);
        ins(0x7b, 10, 2, 0, info + field);
      }
      if (!cache) {
        ins(0x79, 2, 1, 0, 80 - ac.bias);
        ins(0x7b, 10, 2, 0, info + 16);
        ins(0x7a, 10, 0, 0, info + 40);
        ins(0x61, 2, 1, 0, 1 - ac.bias);
        ins(0x7b, 10, 2, 0, info + 48);
      } else if (!prior) ins(0x7a, 10, 0, 0, info + 40);
    }
  if (!prior) {
    ac.record(program, 1);
    ptr(1, 1, 8 - ac.bias);
    ins(0x7b, 10, 1, 0, ix);
    ptr(1, 10, metas);
    ins(0x7b, 10, 1, 0, ix + 8);
    ins(0x7a, 10, 0, n, ix + 16);
    if (fold) ptr(1, 1, data - metas);
    else ptr(1, 10, data);
    ins(0x7b, 10, 1, 0, ix + 24);
    ins(0x7a, 10, 0, token ? 9 : 12, ix + 32);
  }
  if (args.length === n + 2) {
    const list = args[n + 1];
    check(ts.isArrayLiteralExpression(list));
    const last = list.elements.at(-1);
    check(last && ts.isIdentifier(last));
    const d = derived.get(last.text);
    check(d && d.seeds.length + 1 === list.elements.length);
    const before = ts.factory.createArrayLiteralExpression(list.elements.slice(0, -1));
    check(JSON.stringify(seedList(before)) === JSON.stringify(d.seeds));
    const signer = reserve(16);
    ptr(4, prepared ? 4 : 10, d.parts);
    ins(0x7b, 10, 4, 0, signer);
    ins(0x7a, 10, 0, d.seeds.length + 1, signer + 8);
    if (fold) ptr(4, 4, signer - d.parts);
    else ptr(4, 10, signer);
    ins(IMM, 5, 0, 1);
  } else {
    ins(IMM, 4);
    ins(IMM, 5);
  }
  // r1 still addresses the data buffer when the frame was just built.
  if (fold && !prior) ptr(1, 1, ix - data);
  else ptr(1, 10, ix);
  if (!prepared) {
    ptr(2, 10, infos);
    ins(IMM, 3, 0, n);
  }
  ins(CALL, 0, 0, 0xa22b9c85 | 0); // sol_invoke_signed_c
  if (tail) {
    // Both success (zero) and failure are already in the return register.
    ins(EXIT);
    return;
  }
  const success = ins(0x15, 0);
  ins(EXIT);
  bind(success);
}
