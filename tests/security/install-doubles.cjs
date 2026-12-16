// Redirect the hosted clients and the framework cache call to local doubles
// before the application modules load. tsx compiles the app to CommonJS, so
// this patches Node's resolver rather than the ESM loader.
const Module = require("node:module");
const path = require("node:path");

const redirects = {
  "@/lib/supabase/server": path.join(__dirname, "supabase-double.cjs"),
  "@/lib/auth/require-auth": path.join(__dirname, "require-auth-double.cjs"),
};

const cacheDouble = path.join(__dirname, "cache-double.cjs");
const appCallers = [
  `${path.sep}app${path.sep}api${path.sep}documents${path.sep}route.ts`,
  `${path.sep}app${path.sep}actions${path.sep}documents${path.sep}upload.ts`,
];

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (Object.prototype.hasOwnProperty.call(redirects, request)) {
    return redirects[request];
  }
  const parentFile = parent && parent.filename ? parent.filename : "";
  if (request === "next/cache" && appCallers.some((caller) => parentFile.endsWith(caller))) {
    return cacheDouble;
  }
  return originalResolve.call(this, request, parent, isMain, options);
};
