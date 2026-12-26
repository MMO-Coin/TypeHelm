import { copyFileSync, mkdirSync } from "node:fs";

// Ship the same compiled wizard as the CLI. The starter files come from the pinned CLI dependency.
mkdirSync("dist", { recursive: true });
copyFileSync("../../dist/create.js", "dist/create.js");
copyFileSync("../../LICENSE", "dist/LICENSE");
