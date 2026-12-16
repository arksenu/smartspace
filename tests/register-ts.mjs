import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));

function isProjectFile(url) {
  return url.startsWith("file:") && url.includes("/repos/smartspace/") && !url.includes("/node_modules/");
}

function resolveExisting(base) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const resolved = resolveExisting(path.join(ROOT, specifier.slice(2)));
    if (!resolved) throw new Error(`Cannot resolve ${specifier}`);
    return { url: resolved, shortCircuit: true };
  }

  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    context.parentURL &&
    isProjectFile(context.parentURL)
  ) {
    const parent = fileURLToPath(context.parentURL);
    const resolved = resolveExisting(path.resolve(path.dirname(parent), specifier));
    if (resolved) return { url: resolved, shortCircuit: true };
  }

  try {
    return await nextResolve(specifier, context);
  } catch {
    // Next 14 has no package exports map, so Node's ESM resolver will not
    // turn `next/server` into `next/server.js`. The package's own resolver does.
    const resolved = require.resolve(specifier);
    return { url: pathToFileURL(resolved).href, shortCircuit: true };
  }
}

export async function load(url, context, nextLoad) {
  if (isProjectFile(url) && (url.endsWith(".ts") || url.endsWith(".tsx"))) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        sourceMap: false,
      },
      fileName: fileURLToPath(url),
    });
    return {
      format: "module",
      source: transpiled.outputText,
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
