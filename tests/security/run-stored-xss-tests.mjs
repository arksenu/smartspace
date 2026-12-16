import { build } from "esbuild";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const outdir = path.join(here, ".generated");
const outfile = path.join(outdir, "stored-xss-search-results.test.mjs");

await mkdir(outdir, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: [path.join(here, "stored-xss-search-results.test.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  jsx: "automatic",
  alias: { "@": root },
  sourcemap: "inline",
});

const child = spawn(process.execPath, ["--test", outfile], {
  cwd: root,
  stdio: "inherit",
});

const code = await new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("exit", (status) => resolve(status ?? 1));
});

process.exit(code);
