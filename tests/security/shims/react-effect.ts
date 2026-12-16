/** Runs effect bodies when the auth handler function is invoked outside React. */
export function useEffect(effect: () => void | (() => void)) {
  effect();
}

export function useState<T>(initial: T | (() => T)): [T, (value: T) => void] {
  const value = typeof initial === "function" ? (initial as () => T)() : initial;
  return [value, () => {}];
}
