import { isWritable, type AccountParam, type ProgramModel } from "../model.js";
import { accountLimit } from "../emit/shared.js";
import { check, type Assembler } from "./assembler.js";
import { EXIT, IMM, JA, MOV, type Instruction } from "./isa.js";

// Serialized loader records. Duplicate entries point back to the original
// account, so loads after a write or a CPI see the live bytes.
const TOKEN = Buffer.from("06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9", "hex");
const TOKEN22 = Buffer.from("06ddf6e1ee758fde18425dbce46ccddab61afc4d83b90d27febdf928d8a18bfc", "hex");

export function accounts(a: Assembler, model: ProgramModel, division = false, settlement = false, pack = false, trim = false, fold = false) {
  const { ins, bind, literal, fail, ptr, reserve, code } = a;
  const ix = model.instructions[0],
    count = ix.accounts.length,
    limit = accountLimit(model);
  check(count <= limit);
  const fast = model.constants.get("SBPF_V3_FINANCE")?.value === true;
  const fusion = fast && model.constants.get("SBPF_V3_FUSION")?.value === true;
  const dispatch = fusion && model.constants.get("SBPF_V3_DISPATCH")?.value === true;
  const table = reserve(limit * 8);
  const fields = new Map<string, { offset: number; kind: "pubkey" | "int" }>();
  const byName = new Map(ix.accounts.map((p) => [p.name, p]));
  function named(name: string) {
    const p = byName.get(name);
    check(p);
    return p;
  }
  function record(p: AccountParam, reg: number) {
    if (p.index === 0) ins(MOV, reg, 6);
    else ins(0x79, reg, 10, 0, table + 8 * p.index);
  }

  const raw = model.constants.get("SBPF_V3_RAW")?.value === true;
  const length = ix.discriminator.length;
  check([1, 2, 4, 8].includes(length));
  function checkTag(data: number, short?: Instruction[]) {
    if (short) short.push(ins(0xa5, 5, 0, length + ix.minArgsSize));
    else fail(ins(0xa5, 5, 0, length), 100, "instruction data too short");
    ins(length === 1 ? 0x71 : length === 2 ? 0x69 : length === 4 ? 0x61 : 0x79, 3, data);
    const tag = ix.discriminator.reduceRight((v, b) => (v << 8n) | BigInt(b), 0n);
    if (fast && tag <= 0x7fffffffn) fail(ins(0x55, 3, 0, Number(tag)), 101, "unknown instruction");
    else {
      literal(4, tag);
      fail(ins(0x5d, 3, 4), 101, "unknown instruction");
    }
  }
  const writable = ix.accounts.filter((p) => isWritable(p.kind));
  const distinct = count <= 12 && writable.length >= (fusion ? 2 : 3);
  const decode = dispatch && model.constants.get("SBPF_V3_DECODE")?.value === true && count <= 12;
  const reduce = decode && model.constants.get("SBPF_V3_REDUCE")?.value === true;
  const abi = reduce && model.constants.get("SBPF_V3_ABI")?.value === true;
  // On multi-account settlement paths keep the key address in the
  // account table. Both the exact walk and duplicate walk use this origin.
  // With one tagged state record the loader base itself is sufficient.
  // Include the count word in field displacements on both loader paths.
  const singleBase = fold && !raw && count === 1 && ix.accounts[0].kind.kind === "account";
  const bias = singleBase ? -8 : settlement && abi && distinct && !raw ? 8 : 0;
  // A matching four-byte prefix proves uniqueness and writability together.
  // Any other flag combination restarts the walk before validation.
  const packed = (p: AccountParam) => pack && bias && p.index > 0 && isWritable(p.kind) && (p.kind.kind === "token" || p.kind.kind === "account");
  // Share one slow validator when every token has the same writable
  // requirement. Mixed and read-only token lists use per-account checks.
  const tokens = ix.accounts.filter((p) => p.kind.kind === "token");
  const sharedTokens = tokens.length >= 2 && tokens.every(packed);
  const firstSigner = decode && ix.accounts[0]?.kind.kind === "signer";
  const guard = trim && model.constants.get("SBPF_V3_GUARD")?.value === true;
  const blend = guard && model.constants.get("SBPF_V3_BLEND")?.value === true;
  const signerFirst = guard && firstSigner && model.constants.get("SBPF_V3_SIGNER_FIRST")?.value === true;
  const batch = guard && sharedTokens && tokens.every((p, i) => p.index === tokens[0].index + i && p.kind.kind === "token" && !p.kind.init);
  const shortWalk = batch && !blend && model.constants.get("SBPF_V3_SMALL")?.value === true;
  // The general walk retains tag, signer, ownership and alias error
  // precedence for short payloads. Only exact records skip its final test.
  const earlyLength = trim && bias === 8 && ix.minArgsSize > 0 && !shortWalk;
  function signer(base: number, offset: number) {
    ins(0x71, 0, base, 0, offset);
    fail(ins(0x15, 0), 3010, "account must sign");
  }

  // Agave can supply the instruction data address in r2. Older loaders
  // leave it zero. Only the exact-count path can avoid the general walk.
  // Preserve r1 until the last possible restart, before any user code.
  function directInput() {
    const slow = signerFirst ? [] : [ins(0x15, 2)];
    ins(0x79, 4, 1);
    slow.push(ins(0x55, 4, 0, count));
    // Only the explicit signer-first mode changes precedence when a
    // signature and the instruction encoding are both invalid.
    if (signerFirst) {
      signer(1, 9);
      slow.push(ins(0x15, 2));
    }
    ins(0x79, 5, 2, 0, -8);
    checkTag(2, earlyLength ? slow : undefined);
    if (firstSigner && !signerFirst) signer(1, 9);
    ins(MOV, 7, 2);
    ptr(6, 1, 8 + bias);
    if (count > 1) {
      // With a distinct fast path, the final record pointer in r9 is
      // above every legal count. The slow walk stores the count there.
      const cursor = abi && distinct ? 9 : 4;
      ins(MOV, cursor, 6);
      for (const [i, p] of ix.accounts.entries()) {
        if (i) {
          ins(packed(p) ? 0x61 : 0x71, 3, cursor, 0, -bias);
          slow.push(ins(0x55, 3, 0, packed(p) ? 0x100ff : 255));
          ins(0x7b, 10, cursor, 0, table + 8 * i);
        }
        const k = p.kind;
        const size = k.kind === "token" ? 165 : k.kind === "account" && k.struct.size ? 8 + k.struct.size : undefined;
        const last = i === count - 1;
        // The last record does not need a stride. Validate its size only
        // when later checks rely on the exact-size marker in r9.
        if (last && (!distinct || !size)) break;
        ins(0x79, 3, cursor, 0, 80 - bias);
        if (size || k.kind === "signer") {
          slow.push(ins(0x55, 3, 0, size ?? 0));
          if (!last) ins(0x07, cursor, 0, 88 + 10240 + 8 + Math.ceil((size ?? 0) / 8) * 8);
        } else {
          ins(0x0f, cursor, 3);
          ins(0x07, cursor, 0, 88 + 10240 + 8 + 7);
          ins(0x57, cursor, 0, -8);
        }
      }
      if (distinct && !abi) ins(IMM, 9, 0, 256);
    }
    return slow;
  }
  // Raw programs have exactly one fixed state record. Validate its size
  // before using the constant stride, including on loaders without r2.
  let rawOffset = 0;
  function rawInput() {
    const state = ix.accounts[0]?.kind;
    check(abi && count === 1 && state?.kind === "account");
    const size = state.struct.size;
    check(size && size < 32000 && size % 8 === 0 && ix.minArgsSize <= 32000);
    ins(0x79, 4, 1);
    fail(ins(0x55, 4, 0, 1), 3005, "expected one account");
    const data = 88 + size + 10240 + 8 + 8;
    // A single fixed raw record lets all fields use signed 16-bit
    // displacements from the loader input. Keep the old pointers when
    // even the final owner comparison would be outside that range.
    if (division && 8 + data + ix.minArgsSize + 24 <= 32767) rawOffset = 8 + data;
    ptr(6, 1, rawOffset ? 0 : 8);
    ins(0x79, 3, 6, 0, 80);
    fail(ins(0x55, 3, 0, size), 3003, "invalid raw account size");
    if (!rawOffset) ptr(7, 6, data);
    ins(0x79, 5, 7, 0, -8);
    fail(ins(0x55, 5, 0, ix.minArgsSize), 102, "invalid raw instruction size");
  }
  if (raw) rawInput();
  if (shortWalk && signerFirst) {
    ins(0x79, 4, 1);
    const otherCount = ins(0x55, 4, 0, count);
    signer(1, 9);
    bind(otherCount);
  }
  const misses = decode && !raw && !shortWalk ? directInput() : undefined;
  const done = misses && !reduce ? ins(JA) : undefined;
  const resume = code.length;
  const single = fusion && count === 1;
  const keepLength =
    !decode && dispatch && single && ix.accounts[0].kind.kind === "account" && !!ix.accounts[0].kind.struct.size && ix.accounts[0].kind.struct.size <= 31992;
  // The general walk accepts duplicate and extended records. With direct
  // inputs, put it after the main body so ordinary calls fall through.
  function walk() {
    if (misses) bind(...misses);
    ins(0x79, 2, 1);
    const exact = !decode && dispatch && count > 0 && count <= 12;
    function checkLimit() {
      fail(ins(0x25, 2, 0, limit), 5113, `at most ${limit} accounts per instruction`);
    }
    // The exact-count path is already bounded by the model's account limit.
    if (!exact) checkLimit();
    ptr(6, 1, 8 + bias);
    if (!single || decode) ins(MOV, 7, 6);
    if (!fusion) ins(MOV, 9, 2);
    function advance() {
      ins(0x79, 3, 7, 0, 80 - bias);
      ins(0x0f, 7, 3);
      ins(0x07, 7, 0, 88 + 10240 + 8 + 7);
      ins(0x57, 7, 0, -8);
    }
    // Unroll the common exact-count, distinct-record case. A duplicate
    // restarts the general walk before any validation or user-visible write.
    const slow: Instruction[] = [];
    if (!decode && count && count <= 12) {
      slow.push(ins(0x55, 2, 0, count));
      for (let i = 0; i < count; i++) {
        if (i) {
          ins(0x71, 3, 7, 0, -bias);
          slow.push(ins(0x55, 3, 0, 255));
          ins(0x7b, 10, 7, 0, table + i * 8);
        }
        const k = ix.accounts[i].kind;
        // Use constant strides only after checking the actual byte count.
        // Overallocated state and token extensions take the general walk.
        const size = k.kind === "token" ? 165 : k.kind === "account" && k.struct.size ? 8 + k.struct.size : undefined;
        if (fast && size && size <= 32000) {
          const lengthReg = keepLength ? 9 : 3;
          ins(0x79, lengthReg, single ? 6 : 7, 0, 80);
          slow.push(ins(0x55, lengthReg, 0, size));
          if (single) ins(MOV, 7, 6);
          ins(0x07, 7, 0, 88 + 10240 + 8 + Math.ceil(size / 8) * 8);
        } else {
          if (single) ins(MOV, 7, 6);
          advance();
        }
      }
    }
    const ready: Instruction[] = [];
    if (slow.length) {
      if (distinct) ins(IMM, 9, 0, 256); // above every legal count, all records unique
      ready.push(ins(JA));
      bind(...slow);
      if (exact) checkLimit();
      ins(MOV, 7, 6);
    }
    if (fusion) ins(MOV, 9, 2);
    ready.push(ins(0x15, 2));
    const needsTable = !reduce || count > 1;
    if (needsTable) ptr(4, 10, table);
    const loop = code.length;
    ins(0x71, 3, 7, 0, -bias);
    const repeat = ins(0x55, 3, 0, 255);
    if (needsTable) ins(0x7b, 4, 7);
    advance();
    const next = ins(JA);
    bind(repeat);
    if (needsTable) {
      ins(0x67, 3, 0, 3);
      ins(0x0f, 3, 10);
      ins(0x79, 3, 3, 0, table);
      ins(0x7b, 4, 3);
    }
    ins(0x07, 7, 0, 8);
    bind(next);
    if (needsTable) ins(0x07, 4, 0, 8);
    ins(0x07, 2, 0, -1);
    ins(0x55, 2).target = loop;
    if (fusion && !distinct && count && count <= 12) ins(MOV, 2, 9);
    if (keepLength) ins(0x79, 9, 6, 0, 80);
    bind(...ready);
    ins(0x79, 5, 7, 0, -bias);
    if (bias !== 8) ins(0x07, 7, 0, 8 - bias);
    checkTag(7);
    if (count) fail(ins(0xa5, fusion && !distinct && count <= 12 ? 2 : 9, 0, count), 3005, "not enough accounts");
    if (firstSigner) signer(6, 1 - bias);
  }
  if (!reduce || shortWalk) walk();
  if (done) bind(done);
  if (!raw && (!fusion || ix.accounts.some((p) => p.kind.kind === "account") || [...ix.imports.values()].includes("findProgramAddressBump"))) {
    ins(MOV, 8, 7);
    ins(0x0f, 8, 5);
  }

  // r1 is the current record. Consecutive token checks share the four
  // words of the program id in r2..r5. Reload the argument length later.
  const otherOwners: { edge: Instruction; resume: number }[] = [];
  const deferred: { edges: Instruction[]; resume: number }[] = [];
  let cached = false;
  function tokenId() {
    for (let i = 0; i < 4; i++) literal(i + 2, TOKEN.readBigUInt64LE(i * 8));
  }
  function classicMismatch(off: number) {
    if (!cached) tokenId();
    cached = true;
    const edges: Instruction[] = [];
    for (let i = 0; i < 4; i++) {
      ins(0x79, 0, 1, 0, off + i * 8 - bias);
      edges.push(ins(0x5d, 0, i + 2));
    }
    return edges;
  }
  function different(off: number, key: Buffer, base = 1) {
    const branches: Instruction[] = [];
    for (let j = 0; j < 32; j += 8) {
      ins(0x79, 2, base, 0, off + j - bias);
      const word = key.readBigUInt64LE(j);
      if (word === 0n) branches.push(ins(0x55, 2));
      else {
        literal(3, word);
        branches.push(ins(0x5d, 2, 3));
      }
    }
    return branches;
  }
  // A deployed SBPF program cannot have the native System Program's
  // all-zero id. A full owner match therefore proves initialization.
  // Keep the lamports and four owner checks on the mismatch path so
  // an empty system record still reports 3012 before the owner error.
  const ownerMisses = new Map<number, Instruction[]>();
  const firstWordMisses: Instruction[] = [];
  let rawOwnerLoad: Instruction | undefined;
  function initialized(base = 1) {
    ins(0x79, 2, base, 0, 72 - bias);
    const funded = ins(0x55, 2);
    const owned = different(40, Buffer.alloc(32), base);
    fail(ins(JA), 3012, "account is not initialized");
    bind(funded, ...owned);
  }
  function exactRecords() {
    return abi ? ins(0x25, 9, 0, limit) : ins(0x15, 9, 0, 256);
  }
  function token() {
    if (sharedTokens && !cached) {
      tokenId();
      cached = true;
    }
    const slow = sharedTokens ? ins(0xb5, 9, 0, limit) : undefined;
    const other = classicMismatch(40);
    // The fast walk already observed each exact length. A duplicate,
    // extension or extra account uses the normal checks in source order.
    if (slow) {
      deferred.push({ edges: [slow, ...other], resume: code.length });
    } else {
      const sized = fusion && distinct ? exactRecords() : undefined;
      ins(0x79, 0, 1, 0, 80 - bias);
      fail(ins(0x55, 0, 0, 165), 3003, "not an initialized token account");
      if (sized) {
        bind(sized);
        deferred.push({ edges: other, resume: code.length });
      } else {
        const classic = ins(JA);
        bind(...other);
        ins(IMM, 5, 0, otherOwners.length);
        const edge = ins(JA);
        otherOwners.push({ edge, resume: code.length });
        bind(classic);
      }
    }
    ins(0x71, 0, 1, 0, 88 + 108 - bias);
    fail(ins(0x15, 0), 3003, "not an initialized token account");
  }
  // A run of adjacent, writable tokens has identical validation rules.
  // A miss restarts just this run, in source order and before any writes.
  // The general loop keeps the four classic owner words live in r2..r5.
  const retryTokens: Instruction[] = [];
  let afterTokens = 0;
  function tokenState() {
    ins(0x71, 0, 1, 0, 88 + 108 - bias);
    fail(ins(0x15, 0), 3003, "not an initialized token account");
  }
  function tokenRun() {
    if (!cached) tokenId();
    cached = true;
    retryTokens.push(shortWalk ? ins(JA) : ins(0xb5, 9, 0, limit));
    if (!shortWalk)
      for (const t of tokens) {
        record(t, 1);
        retryTokens.push(...classicMismatch(40));
        tokenState();
      }
    afterTokens = code.length;
  }
  function checkOtherOwners() {
    if (!otherOwners.length && !deferred.length && !retryTokens.length) return;
    // Keep the uncommon Token-2022 owner path out of the classic path.
    // r5 selects the continuation after the shared check.
    const done = reduce ? undefined : ins(JA);
    for (const { edges, resume } of deferred) {
      bind(...edges);
      ins(IMM, sharedTokens ? 0 : 5, 0, otherOwners.length);
      otherOwners.push({ edge: ins(JA), resume });
    }
    bind(...otherOwners.map((o) => o.edge));
    let classic: Instruction | undefined;
    const preserve = trim && sharedTokens;
    let index = 0,
      loop = 0;
    if (batch) {
      bind(...retryTokens);
      index = reserve();
      ins(0x7b, 10, 9, 0, index);
      ins(IMM, 9, 0, -tokens.length * 8);
      loop = code.length;
      ins(MOV, 1, 10);
      ins(0x0f, 1, 9);
      ins(0x79, 1, 1, 0, table + 8 * (tokens.at(-1)!.index + 1));
    }
    if (sharedTokens) {
      // Both entries have the classic id in r2..r5. Keep the resume
      // index out of those registers until the owner is known.
      if (!batch) {
        index = reserve();
        ins(0x7b, 10, 0, 0, index);
      }
      ins(0x71, 0, 1, 0, 2 - bias);
      fail(ins(0x15, 0), 2000, "account must be writable (mut)");
      cached = true;
      const alternative = classicMismatch(40);
      ins(0x79, 0, 1, 0, 80 - bias);
      fail(ins(0x55, 0, 0, 165), 3003, "not an initialized token account");
      if (!batch) ins(0x79, 0, 10, 0, index);
      classic = ins(JA);
      bind(...alternative);
      if (!preserve) ins(0x79, 5, 10, 0, index);
    }
    // Reuse the owner constants after a Token-2022 account. Only the
    // walk marker needs to be saved while comparing the alternate id.
    const marker = preserve ? reserve() : 0;
    if (preserve) ins(0x7b, 10, 9, 0, marker);
    const wrong = preserve
      ? [0, 8, 16, 24].map((j) => {
          ins(0x79, 0, 1, 0, 40 + j - bias);
          literal(9, TOKEN22.readBigUInt64LE(j));
          return ins(0x5d, 0, 9);
        })
      : different(40, TOKEN22);
    const size = preserve ? 0 : 4;
    ins(0x79, size, 1, 0, 80 - bias);
    const base = ins(0x15, size, 0, 165);
    const invalid = (b: Instruction) => fail(b, 3003, "not an initialized token account");
    invalid(ins(0xa5, size, 0, 165));
    invalid(ins(0x15, size, 0, 355));
    ins(0x71, preserve ? 0 : 2, 1, 0, 88 + 165 - bias);
    invalid(ins(0x55, preserve ? 0 : 2, 0, 2));
    const extended = ins(JA);
    if (blend && model.constants.get("COMPACT_ERRORS")?.value === true && ownerMisses.has(1)) {
      // Compact errors have identical codes and no diagnostic text.
      ownerMisses.get(1)!.push(...wrong);
    } else {
      bind(...wrong);
      initialized();
      fail(ins(JA), 3007, "not owned by a token program");
    }
    bind(base, extended);
    if (preserve) {
      ins(0x79, 9, 10, 0, marker);
      if (!batch) ins(0x79, 0, 10, 0, index);
    } else {
      ins(MOV, 0, 5);
      tokenId();
    }
    if (classic) bind(classic);
    if (batch) {
      tokenState();
      ins(0x07, 9, 0, 8);
      ins(0x55, 9).target = loop;
      ins(0x79, 9, 10, 0, index);
      ins(JA).target = afterTokens;
      return;
    }
    for (const [i, o] of otherOwners.entries()) ins(i === otherOwners.length - 1 ? JA : 0x15, 0, 0, i === otherOwners.length - 1 ? 0 : i).target = o.resume;
    if (done) bind(done);
  }
  for (const [i, p] of ix.accounts.entries()) {
    const k = p.kind;
    check(i === p.index && !p.group && !p.optional && !p.constraints.hasOne.length && Object.keys(p.constraints).every((key) => key === "hasOne"));
    if (batch && k.kind === "token") {
      if (i === tokens[0].index) tokenRun();
      continue;
    }
    if (k.kind !== "token" && k.kind !== "tokenProgram") cached = false;
    const base = fusion && !i && (k.kind === "account" || k.kind === "signer" || k.kind === "info") ? 6 : 1;
    if (base === 1) record(p, 1);
    if (k.kind === "signer" && !(firstSigner && i === 0)) {
      ins(0x71, 2, base, 0, 1 - bias);
      fail(ins(0x15, 2), 3010, "account must sign");
    }
    if (isWritable(k) && !(sharedTokens && k.kind === "token")) {
      const validated = packed(p) && !shortWalk ? exactRecords() : undefined;
      ins(0x71, 0, base, 0, 2 - bias);
      fail(ins(0x15, 0), 2000, "account must be writable (mut)");
      if (validated) bind(validated);
    }
    if (k.kind === "account") {
      const s = k.struct;
      check(s.layout === "fixed" && !s.vec && !s.idlMeta?.serialization && s.accountDiscriminator.length === 8 && s.size && s.size < 32000);
      const start = raw ? 88 : 96;
      let offset = start;
      for (const f of s.fields) {
        check((f.type.kind === "int" && f.type.name === "u64" && !f.type.f64) || f.type.kind === "pubkey");
        check(!["key", "lamports", "dataLen", "isSigner", "isWritable", "pdaBump"].includes(f.name));
        fields.set(p.name + "." + f.name, { offset, kind: f.type.kind });
        offset += f.type.kind === "int" ? 8 : 32;
      }
      check(offset === start + s.size);
      if (blend && (!raw || rawOffset)) {
        const misses = ownerMisses.get(base) ?? [];
        ownerMisses.set(base, misses);
        for (let j = 0; j < 32; j += 8) {
          const load = ins(0x79, 2, base, 0, 40 + j - bias);
          if (raw) rawOwnerLoad = load;
          ins(0x79, 3, raw ? 7 : 8, 0, raw ? ix.minArgsSize + j : j);
          // On these paths r2 still holds the first owner word on a miss.
          ((base === 1 || singleBase) && !j ? firstWordMisses : misses).push(ins(0x5d, 2, 3));
        }
      } else {
        if (reduce) {
          // Keep the first owner word in r2 for the program-id comparison.
          // A nonzero word also proves that the owner is not the system id.
          ins(0x79, 2, base, 0, 40 - bias);
          const live = [ins(0x55, 2)];
          for (const offset of [72, 48, 56, 64]) {
            ins(0x79, 3, base, 0, offset - bias);
            live.push(ins(0x55, 3));
          }
          fail(ins(JA), 3012, "account is not initialized");
          bind(...live);
        } else initialized(base);
        for (let j = 0; j < 32; j += 8) {
          if (!reduce || j) ins(0x79, 2, base, 0, 40 + j - bias);
          ins(0x79, 3, raw ? 7 : 8, 0, raw ? ix.minArgsSize + j : j);
          fail(ins(0x5d, 2, 3), 3007, "account not owned by this program");
        }
      }
      if (raw) continue;
      const sized = fusion && distinct && !shortWalk && 8 + s.size <= 32000 ? exactRecords() : undefined;
      if (!keepLength) ins(0x79, 2, base, 0, 80 - bias);
      fail(ins(0xa5, keepLength ? 9 : 2, 0, 8 + s.size), 3003, "account data too small");
      if (sized) bind(sized);
      ins(0x79, 2, base, 0, 88 - bias);
      const disc = Buffer.from(s.accountDiscriminator).readBigUInt64LE();
      if (fast && disc <= 0x7fffffffn) fail(ins(0x55, 2, 0, Number(disc)), 3002, "account discriminator mismatch");
      else {
        literal(3, disc);
        fail(ins(0x5d, 2, 3), 3002, "account discriminator mismatch");
      }
    } else if (k.kind === "token" && !k.init) token();
    else if (k.kind === "system" || (k.kind === "tokenProgram" && k.flavor === "token")) {
      for (const b of k.kind === "system" ? different(8, Buffer.alloc(32)) : classicMismatch(8)) fail(b, 3008, "unexpected program address");
    } else check(k.kind === "signer" || (k.kind === "info" && !k.systemOwned));
  }
  if (!reduce) checkOtherOwners();
  const skipPairs = distinct && !shortWalk ? exactRecords() : undefined;
  // Cache record addresses through the pairwise alias checks. r5 still
  // holds the argument length when no token metadata was needed.
  const regs = [1, 2, 3, 4, 0];
  const keepPairs = reduce && writable.length >= 2 && writable.length <= regs.length;
  if (keepPairs) writable.forEach((p, i) => record(p, regs[i]));
  for (const [i, p] of writable.entries()) {
    if (i + 1 === writable.length) break;
    if (!keepPairs) record(p, 1);
    for (let j = i + 1; j < writable.length; j++) {
      const q = writable[j];
      if (!keepPairs) record(q, 2);
      fail(ins(0x1d, keepPairs ? regs[i] : 1, keepPairs ? regs[j] : 2), 2040, `${p.name} and ${q.name} must be different accounts`);
    }
  }
  if (skipPairs && !earlyLength) bind(skipPairs);
  if (ix.minArgsSize && ix.accounts.some((p) => p.kind.kind === "token" || p.kind.kind === "tokenProgram")) ins(0x79, 5, 7, 0, -8);
  if (!raw && ix.minArgsSize) fail(ins(0xa5, 5, 0, length + ix.minArgsSize), 102, "instruction data too short");
  if (skipPairs && earlyLength) bind(skipPairs);
  function finish() {
    if (reduce && !raw) {
      if (!shortWalk) {
        walk();
        ins(JA).target = resume;
      }
      checkOtherOwners();
    }
    for (const [base, misses] of ownerMisses) {
      bind(...misses);
      // The raw allocator may defer the r1 to r6 copy past all guards.
      // Use the same base and displacement as the final owner load.
      const reg = rawOwnerLoad?.src ?? base;
      const offset = rawOwnerLoad ? rawOwnerLoad.off - 64 : -bias;
      for (const pos of [40, 72, 48, 56, 64]) {
        ins(0x79, 2, reg, 0, pos + offset);
        if ((base === 1 || singleBase) && pos === 40) bind(...firstWordMisses);
        fail(ins(0x55, 2), 3007, "account not owned by this program");
      }
      if (model.constants.get("COMPACT_ERRORS")?.value === true) {
        ins(IMM, 0, 0, 3012);
        ins(EXIT);
      } else fail(ins(JA), 3012, "account is not initialized");
    }
  }
  return { named, record, fields, table, finish, rawOffset, bias, pack };
}
export type Accounts = ReturnType<typeof accounts>;
