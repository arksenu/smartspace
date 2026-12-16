export function redirect(url: string): never {
  const error = new Error("NEXT_REDIRECT") as Error & { digest: string };
  error.digest = `NEXT_REDIRECT;${url}`;
  throw error;
}

export function useRouter() {
  return {
    push() {},
    replace() {},
    refresh() {},
  };
}
