import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const stubs = fileURLToPath(new URL("./stubs/", import.meta.url));

const specifierStubs = new Map([
  ["@/lib/embeddings", path.join(stubs, "embeddings.mjs")],
  ["@/lib/supabase/server", path.join(stubs, "supabase-server.mjs")],
]);

function fileWithExtension(base) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export async function resolve(specifier, context, nextResolve) {
  const stub = specifierStubs.get(specifier);
  if (stub) {
    return nextResolve(pathToFileURL(stub).href, context);
  }

  // require-auth imports ./get-user. Keep that check, and substitute the session.
  if (
    context.parentURL?.includes("/lib/auth/require-auth.ts") &&
    (specifier === "./get-user" || specifier === "./get-user.ts")
  ) {
    return nextResolve(pathToFileURL(path.join(stubs, "get-user.mjs")).href, context);
  }

  if (specifier.startsWith("@/")) {
    const resolved = fileWithExtension(path.join(root, specifier.slice(2)));
    if (resolved) {
      return nextResolve(pathToFileURL(resolved).href, context);
    }
  }

  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND" && !path.extname(specifier)) {
      if (context.parentURL && specifier.startsWith(".")) {
        const candidate = fileWithExtension(
          path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
        );
        if (candidate) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
      return nextResolve(`${specifier}.js`, context);
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".ts") || url.endsWith(".tsx")) {
    const source = readFileSync(fileURLToPath(url), "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        sourceMap: false,
      },
      fileName: url,
    });
    return {
      format: "module",
      source: outputText,
      shortCircuit: true,
    };
  }
  return nextLoad(url, context);
}
