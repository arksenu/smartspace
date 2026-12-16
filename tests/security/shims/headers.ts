import { parse } from "cookie";

/**
 * Stands in for next/headers cookies() outside a Next.js request.
 * Values come from the document cookie jar the product client writes.
 */
export async function cookies() {
  return {
    getAll() {
      const parsed = parse(typeof document === "undefined" ? "" : document.cookie || "");
      return Object.entries(parsed).map(([name, value]) => ({
        name,
        value: String(value ?? ""),
      }));
    },
    set(name: string, value: string) {
      document.cookie = `${name}=${encodeURIComponent(value)}; path=/`;
    },
  };
}
