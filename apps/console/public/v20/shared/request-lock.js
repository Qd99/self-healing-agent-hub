/** Lock one user action to a UUID requestId; retries reuse it, new actions reset. */
export function createRequestLock(randomId = () => globalThis.crypto.randomUUID()) {
  let current = null;
  return {
    begin(key) {
      if (current?.inflight && current.key === key) return null;
      if (current?.key === key && current.requestId) {
        current.inflight = true;
        return current.requestId;
      }
      const requestId = randomId();
      current = { key, requestId, inflight: true };
      return requestId;
    },
    succeed() {
      current = null;
    },
    failKeep() {
      if (current) current.inflight = false;
    },
    reset() {
      current = null;
    },
    peek() {
      return current;
    },
  };
}
