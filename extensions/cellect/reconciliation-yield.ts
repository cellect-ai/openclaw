const SCAN_CHUNK_SIZE = 64;
const SCAN_SLICE_MS = 8;

/** Let socket and timer callbacks run during large scans. Check cancellation after the yield. */
export function createReconcileYield(signal: AbortSignal) {
  let scanned = 0;
  let yieldAt = performance.now() + SCAN_SLICE_MS;
  return (): Promise<void> | undefined => {
    if (++scanned < SCAN_CHUNK_SIZE && performance.now() < yieldAt) {
      return undefined;
    }
    scanned = 0;
    return new Promise<void>((resolve) => {
      setImmediate(resolve);
    }).then(() => {
      signal.throwIfAborted();
      yieldAt = performance.now() + SCAN_SLICE_MS;
    });
  };
}
