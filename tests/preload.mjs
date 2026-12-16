import { AsyncLocalStorage } from "node:async_hooks";
import { register } from "node:module";

// Next's compiled async-local-storage reads globalThis.AsyncLocalStorage once,
// at import. Node does not put that constructor on the global object.
globalThis.AsyncLocalStorage = AsyncLocalStorage;

await register(new URL("./register-ts.mjs", import.meta.url).href, {
  parentURL: import.meta.url,
});
