import { readFileSync } from "node:fs";
import { applications, type ApplicationName } from "./create.js";

// Lazy reads keep the program-only compiler and Docker build independent of browser assets.
function asset(file: string) {
  return readFileSync(new URL("../assets/starters/" + file, import.meta.url), "utf8");
}

export function application(name: string, template: ApplicationName) {
  if (!Object.hasOwn(applications, template)) throw new Error("Unknown application template");
  const [title, description, color] = applications[template];
  const source = (file: string) => asset(template + "/" + file).replaceAll("__PROGRAM__", name);
  const render = (file: string) =>
    asset("shared/" + file)
      .replaceAll("__PROGRAM__", name)
      .replaceAll("__APP__", title)
      .replaceAll("__DESCRIPTION__", description)
      .replaceAll("__COLOR__", color);
  return {
    program: source("program.ts"),
    test: () => render("test.ts") + "\n" + source("checks.ts"),
    devDependencies: template === "nft-marketplace" ? { "@solana-program/token": "~0.18.0" } : undefined,
    files: {
      "app/scenario.ts": source("scenario.ts"),
      "app/engine.ts": render("engine.ts"),
      "app/server.ts": render("server.ts"),
      "app/index.html": render("index.html"),
      "app/main.js": render("main.js"),
      "app/style.css": render("style.css"),
      "README.md": render("README.md") + "\n" + source("notes.md"),
    },
  };
}
