import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const extensions = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"];
const shims = {
  "next/navigation": path.join(projectRoot, "tests/security/shims/navigation.ts"),
  "next/headers": path.join(projectRoot, "tests/security/shims/headers.ts"),
  "next/cache": path.join(projectRoot, "tests/security/shims/cache.ts"),
};

function asFileUrl(candidate) {
  return pathToFileURL(candidate).href;
}

function resolveLocal(base) {
  const candidates = [
    base,
    ...extensions.map((ext) => base + ext),
    ...extensions.map((ext) => path.join(base, "index" + ext)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  let request = specifier;
  if (request.startsWith("@/")) {
    request = path.join(projectRoot, request.slice(2));
  }

  const isRelative = request.startsWith(".");
  const isAbsolute = path.isAbsolute(request);
  if (isRelative || isAbsolute) {
    const base = isAbsolute
      ? request
      : path.resolve(path.dirname(fileURLToPath(context.parentURL)), request);
    const found = resolveLocal(base);
    if (found) {
      return { url: asFileUrl(found), shortCircuit: true };
    }
  }

  if (shims[specifier]) {
    return { url: asFileUrl(shims[specifier]), shortCircuit: true };
  }

  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      error &&
      error.code === "ERR_MODULE_NOT_FOUND" &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".json")
    ) {
      try {
        return await nextResolve(`${specifier}.js`, context);
      } catch {
        // Fall through to the original error.
      }
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".ts") || url.endsWith(".tsx") || url.endsWith(".jsx")) {
    const filename = fileURLToPath(url);
    let source = fs.readFileSync(filename, "utf8");
    if (filename.endsWith(`${path.sep}components${path.sep}auth${path.sep}electron-auth-handler.tsx`)) {
      source = source
        .replaceAll('from "react"', 'from "@/tests/security/shims/react-effect.ts"')
        .replaceAll('from "sonner"', 'from "@/tests/security/shims/sonner.ts"');
    }
    const loader = url.endsWith(".tsx") || url.endsWith(".jsx") ? "tsx" : "ts";
    const { code } = transformSync(source, {
      loader,
      format: "esm",
      sourcefile: filename,
      target: "es2022",
    });
    return { format: "module", source: code, shortCircuit: true };
  }
  return nextLoad(url, context);
}
