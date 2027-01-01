import { readFileSync } from "node:fs";
import { join } from "node:path";
import { retainedSummary, csv } from "./report.mjs";
const rows = process.argv.slice(2).map((dir) => retainedSummary(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))));
if (!rows.length) throw Error("Expected a completed qualification directory");
process.stdout.write(csv(rows));
