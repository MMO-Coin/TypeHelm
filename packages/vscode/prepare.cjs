// Package the repo's pinned parser. Never load a project's TypeScript into the extension host.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const ts = path.dirname(require.resolve("typescript/package.json", { paths: [root] }));
fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });
for (const file of ["lib/typescript.js", "LICENSE.txt", "ThirdPartyNoticeText.txt"]) {
  fs.copyFileSync(path.join(ts, file), path.join(__dirname, "dist", path.basename(file)));
}
fs.copyFileSync(path.join(root, "LICENSE"), path.join(__dirname, "LICENSE"));
