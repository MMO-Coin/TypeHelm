import type { DatabaseSync } from "node:sqlite";
import { opendirSync, unlinkSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { damaged, pack, readChunk, seal, unpack } from "./frameChunks.js";
import { chunkDirectory, syncDir } from "./storageLayout.js";
import { digest } from "./config.js";
import type { FindingStore } from "@typehelm/history/recovery";
const key = (i: bigint) => String(i).padStart(20, "0");
/** Writers hold the workflow's BEGIN IMMEDIATE lock from staging through checkpoint publication. */
export function frameStore(db: DatabaseSync, state: string, create: boolean, cap: number) {
  const root = chunkDirectory(state, create);
  if (create)
    db.exec(
      "CREATE TABLE frame_chunks(first TEXT PRIMARY KEY,stop TEXT UNIQUE NOT NULL,pin TEXT UNIQUE NOT NULL,size INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE finding_pages(pin TEXT PRIMARY KEY,body BLOB NOT NULL) WITHOUT ROWID",
    );
  const lookup = db.prepare("SELECT * FROM frame_chunks WHERE first<=? ORDER BY first DESC LIMIT 1");
  const get = db.prepare("SELECT CASE WHEN length(body)=? THEN body END AS body FROM finding_pages WHERE pin=?");
  const put = db.prepare("INSERT OR IGNORE INTO finding_pages VALUES(?,?)");
  const add = db.prepare("INSERT INTO frame_chunks VALUES(?,?,?,?)");
  let cache: { pin: string; first: string; stop: string; size: number; read: ReturnType<typeof unpack> } | undefined;
  const pages: FindingStore = {
    read(pin, size) {
      const row = get.get(size, pin);
      if (!row) return null;
      if (!(row.body instanceof Uint8Array)) damaged();
      return row.body;
    },
    write(pin, b) {
      if (digest(b) !== pin) damaged();
      put.run(pin, b);
    },
  };
  return {
    pages,
    root,
    append(start: bigint, frames: readonly Uint8Array[]) {
      if (!frames.length) return;
      const bytes = pack(start, frames, cap);
      add.run(key(start), key(start + BigInt(frames.length)), seal(root, bytes), bytes.length);
    },
    read(ordinal: bigint, limit: number) {
      const id = key(ordinal);
      if (cache && cache.first <= id && cache.stop > id) return cache.read(Number(ordinal - BigInt(cache.first)), limit);
      const row = lookup.get(id);
      if (!row) return null;
      const { first, stop, pin, size } = row;
      if (
        typeof first !== "string" ||
        typeof stop !== "string" ||
        typeof pin !== "string" ||
        typeof size !== "number" ||
        !/^\d{20}$/.test(first) ||
        !/^\d{20}$/.test(stop) ||
        first >= stop
      )
        damaged();
      if (stop <= id) return null;
      const read = unpack(readChunk(root, pin, size, cap), BigInt(first), Number(BigInt(stop) - BigInt(first)));
      cache = { first, stop, pin, size, read };
      return read(Number(ordinal - BigInt(first)), limit);
    },
    clear() {
      cache = undefined;
    },
    check(end: bigint, full = true) {
      if (!full) {
        if ((db.prepare("SELECT max(stop) AS n FROM frame_chunks").get()?.n ?? key(0n)) !== key(end)) damaged();
        return;
      }
      let id = key(0n);
      for (const row of db.prepare("SELECT first,stop FROM frame_chunks ORDER BY first").iterate()) {
        if (row.first !== id || typeof row.stop !== "string" || row.stop <= id) damaged();
        id = row.stop;
      }
      if (id !== key(end)) damaged();
    },
    collect() {
      db.exec("BEGIN IMMEDIATE");
      try {
        const end = db.prepare("SELECT next_ordinal FROM import_checkpoints WHERE id=1").get()?.next_ordinal ?? "0";
        if (typeof end !== "string" || !/^\d{1,20}$/.test(end)) damaged();
        this.check(BigInt(end));
        // Validate every reference before classifying an unreferenced file as an orphan.
        for (const row of db.prepare("SELECT pin,size FROM frame_chunks").iterate()) {
          if (typeof row.pin !== "string" || !/^[a-f0-9]{64}$/.test(row.pin)) damaged();
          const file = lstatSync(join(root, row.pin), { throwIfNoEntry: false });
          if (!file?.isFile() || file.size !== row.size) damaged();
        }
        const referenced = db.prepare("SELECT 1 FROM frame_chunks WHERE pin=?");
        const dir = opendirSync(root);
        let removed = 0;
        try {
          for (let e = dir.readSync(); e; e = dir.readSync()) {
            if (!e.isFile() || !/^([a-f0-9]{64})(\.pending)?$/.test(e.name)) damaged();
            if (referenced.get(e.name)) continue;
            const path = join(root, e.name);
            const stat = lstatSync(path);
            if (!stat.isFile() || stat.size > cap) damaged();
            if (!e.name.endsWith(".pending")) {
              const file = readChunk(root, e.name, stat.size, cap);
              if (file.length < 20 || file.toString("latin1", 0, 4) !== "THF3") damaged();
            }
            unlinkSync(path);
            removed++;
          }
        } finally {
          dir.closeSync();
        }
        syncDir(root);
        return removed;
      } finally {
        db.exec("ROLLBACK");
      }
    },
  };
}
