/** Verify the P3.16 contract against a built checkout. All stores are disposable. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { IDBFactory } from "fake-indexeddb";
import { getAddressDecoder } from "@solana/kit";
import * as sdk from "@typehelm/cli/execution";
import * as node from "@typehelm/cli/execution/node";
import { profiles } from "../dist/authorization/policy.js";
import { checkProductionBaseline } from "./check-production-baseline.ts";

const root = new URL("../", import.meta.url);
const dir = "test/fixtures/adoption/";
const read = (path: string) => readFileSync(new URL(path, root));
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const pin = "27a3a436e7791b209bdf2ea08fba45cd702bbde52939c755524a8024ee1bee47";
type Target = string | { types: string; default: string };
type Surface = Record<string, Record<string, string>>;

export function checkAdoptionFiles(load: (file: string) => Uint8Array = read) {
  const bytes = load(dir + "baseline.json");
  assert.equal(hash(bytes), pin, "P3.16 inventory changed");
  const contract = JSON.parse(Buffer.from(bytes).toString()) as {
    archive: { sha256: string; integrity: string; entries: number };
    package: Record<string, unknown>;
    profiles: object;
    retention: object;
    leaseMs: number;
    heartbeatMs: number;
    sha256: Record<string, string>;
  };
  for (const [file, digest] of Object.entries(contract.sha256)) assert.equal(hash(load(file)), digest, "P3.16 fixture changed: " + file);
  return contract;
}
const baseline = checkAdoptionFiles();
const fixture = <T>(name: string): T => JSON.parse(read(dir + name + ".json").toString());
const api = fixture<{ entries: Record<string, Target>; runtime: Surface; declarations: Surface }>("sdk-api");

export function checkArchive(bytes: Uint8Array) {
  assert.equal(hash(bytes), baseline.archive.sha256, "Reference archive SHA-256 mismatch");
  assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), baseline.archive.integrity, "Reference archive integrity mismatch");
}

export function checkAdoptionPackage(pkg: Record<string, unknown>) {
  const { version: archiveVersion, ...contract } = baseline.package;
  assert.equal(archiveVersion, "0.60.0");
  const candidate = fixture<{ sdk: string; compiler: string }>("migration-scenarios");
  assert.equal(candidate.sdk, candidate.compiler);
  assert.equal(pkg.version, candidate.sdk, "Changed package field: version");
  for (const [key, value] of Object.entries(contract)) assert.deepEqual(pkg[key], value, "Changed package field: " + key);
  assert.equal(Object.keys(api.entries).length, baseline.archive.entries);
  assert.deepEqual(pkg.exports, api.entries, "Changed P3.16 package routes");
  for (const target of Object.values(api.entries)) {
    for (const file of typeof target === "string" ? [target] : [target.types, target.default]) assert(read(file).length, "Empty " + file);
  }
}

export function declarationSnapshot(base: URL, entries: Record<string, Target>) {
  const files = Object.entries(entries).flatMap(([name, t]) => (typeof t === "string" ? [] : [[name, fileURLToPath(new URL(t.types, base))] as const]));
  const program = ts.createProgram(
    files.map(([, file]) => file),
    { module: ts.ModuleKind.NodeNext, noLib: true, types: [] },
  );
  const checker = program.getTypeChecker(),
    printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const declarations: Record<string, Record<string, string>> = {};
  for (const [name, file] of files) {
    const source = program.getSourceFile(file);
    const module = source && checker.getSymbolAtLocation(source);
    assert(module, "Missing declaration entry " + name);
    const symbols = checker.getExportsOfModule(module);
    assert(symbols.length > 0, "Empty declaration entry " + name);
    declarations[name] = Object.fromEntries(
      symbols.map((s) => {
        const target = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
        assert(target.declarations?.length, "Unresolved declaration " + name + " " + s.name);
        const signature = target.declarations.map((d) => printer.printNode(ts.EmitHint.Unspecified, d, d.getSourceFile())).join("\n");
        return [s.name, hash(signature)];
      }),
    );
  }
  return declarations;
}

export function checkSurface(kind: "runtime" | "declarations", actual: Surface) {
  for (const [route, exports] of Object.entries(api[kind]))
    for (const [name, expected] of Object.entries(exports)) {
      assert.equal(actual[route]?.[name], expected, "Changed " + kind + " " + route + " " + name);
    }
}

async function checkRuntime() {
  const values: Surface = {};
  for (const [route, target] of Object.entries(api.entries)) {
    const id = "@typehelm/cli" + route.slice(1);
    const file = typeof target === "string" ? target : target.default;
    assert.equal(import.meta.resolve(id), new URL(file, root).href, "Incorrect package resolution: " + id);
    if (route === ".") await assert.rejects(import(id), /compiled to Solana SBF/);
    else if (route === "./package.json") checkAdoptionPackage((await import(id, { with: { type: "json" } })).default);
    else {
      const m = await import(id);
      values[route] = Object.fromEntries(Object.keys(m).map((name) => [name, typeof m[name]]));
    }
  }
  checkSurface("runtime", values);
}

type Operation = Omit<sdk.BusinessOperation, "nonce"> & { nonce: string; operationId: sdk.BusinessOperationId };
interface Row {
  status: sdk.ExecutionStatus;
  version: 0 | 1;
  nonce: string;
  operationId: sdk.BusinessOperationId;
  executionId: sdk.ExecutionId;
  revision: number;
  action: sdk.RestartAction;
  transactionContext?: string;
  envelope: string;
  pruned?: string;
}
const operations = fixture<Operation[]>("operation-v1");
const rows = fixture<Row[]>("execution-journals");
function operation({ operationId: _, nonce, ...rest }: Operation, value = nonce): sdk.BusinessOperation {
  return { ...rest, nonce: BigInt(value) };
}
const raw = (row: Row): string => JSON.parse(row.envelope.slice(65))[4];
export function checkDefaults(current: typeof profiles) {
  assert.deepEqual(current, baseline.profiles, "Changed approval thresholds");
  assert.deepEqual(sdk.defaultRetention, baseline.retention);
  assert.equal(node.defaultLeaseDurationMs, baseline.leaseMs);
  assert.equal(node.defaultHeartbeatMs, baseline.heartbeatMs);
}

async function checkIdentities() {
  const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
  for (const input of operations) assert.equal(await sdk.deriveBusinessOperationId(operation(input)), input.operationId);
  for (const version of [0, 1]) assert.equal(new Set(rows.filter((r) => r.version === version).map((r) => r.status)).size, 16);
  assert.equal(rows.length, 32);
  for (const row of rows) {
    const op = operation(operations[0], row.nonce);
    assert.equal(await sdk.deriveBusinessOperationId(op), row.operationId);
    const { programAddress, beneficiary, genesisHash } = op;
    const intent: sdk.ExecutionIntent = {
      kind: "transaction",
      programAddress,
      beneficiary,
      genesisHash,
      operationId: row.operationId,
      authority: key(1),
      feePayer: key(2),
      instructions: [{ programAddress, data: Uint8Array.of(5, 8) }],
      policy: {
        version: 1,
        maxPriorityFeeLamports: 500n,
        maxTotalFeeLamports: 90000n,
        maxRentLamports: 90000n,
        maxTipLamports: 0n,
        maxTransactions: 1,
        maxAttempts: 2,
      },
    };
    assert.equal(await sdk.deriveExecutionId(intent), row.executionId);
  }
}

async function checkJournal(journal: sdk.ExecutionJournal, row: Row) {
  const handle = await journal.recover(row.executionId);
  assert(handle, "Missing " + row.status);
  const { state } = handle.entry;
  const saved = JSON.parse(raw(row).slice(65)) as { events: { status: string; signature?: string }[] };
  assert.equal(state.signature, saved.events.find((event) => event.status === "signed")?.signature, "Changed recovered signature");
  assert.deepEqual(
    [state.executionId, state.version, state.status, state.revision, handle.action],
    [row.executionId, row.version, row.status, row.revision, row.action],
  );
  await assert.rejects(handle.append({ ...state, status: "submitting" }), { code: "RECOVERY_REQUIRED" });
}
async function checkOperation(store: sdk.OperationStore, row: Row) {
  const op = operation(operations[0], row.nonce);
  const journal = await sdk.createOperationJournal(store, op, { transactionContext: row.transactionContext });
  assert.deepEqual(await journal.lookup(), { executionId: row.executionId, status: row.status });
  await checkJournal(journal, row);
  await assert.rejects(sdk.createOperationJournal(store, { ...op, beneficiary: op.scope }), { code: "OPERATION_MISMATCH" });
  await assert.rejects(sdk.createOperationJournal(store, op, { transactionContext: "cd".repeat(32) }), { code: "OPERATION_MISMATCH" });
  assert.equal(await store.read(row.operationId), row.envelope);
  if (row.pruned) {
    assert.equal(await journal.prune({ successMs: 0, failureMs: 0, maxSettled: 0 }), 1);
    assert.equal(await store.read(row.operationId), row.pruned);
    assert.deepEqual(await journal.lookup(), { executionId: row.executionId, status: "pruned" });
  }
  journal.close();
}
interface Schema {
  sqlite: { version: number; applicationId: number; ddl: string[]; queued?: Record<string, SQLInputValue> }[];
  indexedDB: { name: string; version: number; table: string; keyPath: null; autoIncrement: boolean; indexes: string[] }[];
}
const schemas = fixture<Schema>("storage-schemas");

// The pinned SQL comes from sqlite_schema in disposable P3.16 stores.
// Never access a user's open database or infer the old schema from today's writer.
async function checkSqlite(path: string, { version, applicationId, ddl, queued }: Schema["sqlite"][number]) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA application_id=" + applicationId + "; PRAGMA user_version=" + version + "; " + ddl.join(";"));
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO executions VALUES (?,?)");
    const bind = db.prepare(version === 1 ? "INSERT INTO operations VALUES (?,?)" : "INSERT INTO execution_leases VALUES (?,?,NULL,0,0,0,0,0)");
    for (const row of rows) {
      insert.run(row.executionId, Buffer.from(raw(row)));
      bind.run(row.operationId, Buffer.from(row.envelope));
    }
    if (queued) db.prepare("INSERT INTO keeper_tasks VALUES (?,?,?,?,?,?,?,?,?)").run(...Object.values(queued));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const journal = await node.openSqliteJournal(path);
  try {
    for (const row of rows) await checkJournal(journal, row);
  } finally {
    journal.close();
  }
  if (version === 1) {
    const store = await node.openSqliteOperationStore(path);
    try {
      for (const row of rows) await checkOperation(store, row);
    } finally {
      store.close();
    }
  } else {
    const keeper = queued ? await node.openSqliteKeeperStore(path) : undefined;
    const leases = keeper?.leases ?? (await node.openSqliteLeaseStore(path));
    try {
      if (keeper) {
        const tasks = keeper.list();
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0].phase, "queued");
        assert.equal(tasks[0].id, operations[0].operationId);
        assert.deepEqual(tasks[0].operation, operation(operations[0]));
        assert.equal(tasks[0].bound, true);
      }
      for (const row of rows) {
        const owner = leases.acquire(row.operationId, "adoption");
        assert(owner);
        try {
          await checkOperation(owner.store, row);
        } finally {
          owner.release();
        }
      }
    } finally {
      if (keeper) keeper.close();
      else leases.close();
    }
  }
  const reopened = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reopened.prepare("PRAGMA user_version").get()?.user_version, version);
  } finally {
    reopened.close();
  }
}

async function checkIndexedDb() {
  const factory = new IDBFactory();
  for (const schema of schemas.indexedDB) {
    const { name, version, table } = schema;
    await new Promise<void>((resolve, reject) => {
      const request = factory.open(name, version);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(table, { keyPath: schema.keyPath, autoIncrement: schema.autoIncrement });
        assert.equal(schema.indexes.length, 0);
        for (const row of rows) {
          if (table === "executions") store.add(raw(row), row.executionId);
          else store.add(row.envelope, row.operationId);
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
    });
  }
  const journal = await sdk.openIndexedDbJournal(undefined, factory);
  try {
    for (const row of rows) await checkJournal(journal, row);
  } finally {
    journal.close();
  }
  const store = await sdk.openIndexedDbOperationStore(undefined, factory);
  try {
    for (const row of rows) await checkOperation(store, row);
  } finally {
    store.close();
  }
  const databases = await factory.databases();
  for (const { name, version } of schemas.indexedDB) assert(databases.some((db) => db.name === name && db.version === version));
}

export async function checkAdoptionRecovery() {
  await checkIdentities();
  const store = sdk.createMemoryOperationStore();
  try {
    for (const row of rows) {
      assert(await store.compareAndSwap(row.operationId, null, row.envelope));
      await checkOperation(store, row);
    }
  } finally {
    store.close();
  }
  await checkIndexedDb();
  const temp = mkdtempSync(join(tmpdir(), "typehelm-adoption-"));
  // Replay at the same instant on slow disks and fast ones. The separate
  // execution-lease tests advance and reverse time to exercise fencing.
  const clock = mock.method(Date, "now", () => 1_800_000_000_000);
  try {
    for (const schema of schemas.sqlite) await checkSqlite(join(temp, "v" + schema.version + ".db"), schema);
  } finally {
    clock.mock.restore();
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function checkAdoptionDeclarations() {
  checkSurface("declarations", declarationSnapshot(root, api.entries));
}

export async function checkAdoptionBaseline() {
  await checkProductionBaseline();
  checkAdoptionPackage(JSON.parse(read("package.json").toString()));
  checkDefaults(profiles);
  checkAdoptionDeclarations();
  await checkRuntime();
  await checkAdoptionRecovery();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 2 && args[0] === "--archive"), "Usage: node scripts/check-adoption-baseline.ts [--archive p3.tgz]");
  if (args.length) checkArchive(readFileSync(args[1]));
  await checkAdoptionBaseline();
  console.log(
    "P3.16 compatibility passed. Checked 16 package entries, frozen signatures, approval policies and 32 restarts in memory, IndexedDB and SQLite v1 to v3.",
  );
}
