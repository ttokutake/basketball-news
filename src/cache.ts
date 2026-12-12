type Entry<T> = { savedAt: number; value: T };
type Listener<T> = (value: T, state: "cached" | "updated" | "stale") => void;
const prefix = "basketball-news:v6:";
const pending = new Map<string, Promise<unknown>>();

function read<T>(key: string): Entry<T> | undefined {
  try {
    const entry = JSON.parse(sessionStorage.getItem(prefix + key) ?? "null");
    if (entry && Number.isFinite(entry.savedAt) && "value" in entry)
      return entry;
  } catch {
    // Storage can be unavailable or contain older data.
  }
}

export async function loadCached<T>(
  key: string,
  ttl: number,
  fetchValue: () => Promise<T>,
  publish: Listener<T>,
  canCache: (value: T) => boolean = () => true,
  forceRefresh = false,
): Promise<void> {
  const cached = read<T>(key);
  const age = cached ? Date.now() - cached.savedAt : Infinity;
  const fresh = !forceRefresh && age >= 0 && age < ttl;
  if (cached) publish(cached.value, fresh ? "cached" : "stale");
  if (fresh) return;

  let request = pending.get(key) as Promise<T> | undefined;
  if (!request) {
    request = Promise.resolve()
      .then(fetchValue)
      .then((value) => {
        if (canCache(value)) {
          try {
            sessionStorage.setItem(
              prefix + key,
              JSON.stringify({ savedAt: Date.now(), value }),
            );
          } catch {
            // A full or disabled storage must not prevent reading.
          }
        }
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, request);
  }

  publish(await request, "updated");
}
