/** Decoded, a conversation takes several times the space of its JSON. */
const SHARE_OF_MEMORY = 0.001;
/** The most that one conversation may take in the cache on disk. */
const BUDGET_WITHOUT_MEMORY_SIZE = 4 * 1024 * 1024;

/** Keeps the conversations opened last decoded, as many as suit this phone's memory. */
export function createDecodedThreadCache<A>(phoneMemory: number | null) {
  const budget = phoneMemory === null ? BUDGET_WITHOUT_MEMORY_SIZE : phoneMemory * SHARE_OF_MEMORY;
  const entries = new Map<string, { readonly raw: string; readonly value: A }>();
  let held = 0;
  const remove = (key: string) => {
    held -= entries.get(key)?.raw.length ?? 0;
    entries.delete(key);
  };
  const put = (key: string, raw: string, value: A) => {
    remove(key);
    if (raw.length > budget) return;
    entries.set(key, { raw, value });
    held += raw.length;
    for (const oldest of entries.keys()) {
      if (held <= budget) return;
      remove(oldest);
    }
  };
  return {
    /** The decoded form of `raw`, unless the conversation changed since. */
    get: (key: string, raw: string): A | undefined => {
      const entry = entries.get(key);
      if (entry?.raw !== raw) return undefined;
      put(key, raw, entry.value);
      return entry.value;
    },
    put,
    remove,
    clear: () => {
      entries.clear();
      held = 0;
    },
  };
}
