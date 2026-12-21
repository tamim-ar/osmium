/** Tiny dependency-free sleep helper (kept local so the storage engine stays self-contained). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
