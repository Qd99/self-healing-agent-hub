const STREAM = "/api/healing/superagent/events/stream";

/** Honest SSE helper: never reports connected while the socket is down. */
export function createEventStream({
  fetchImpl = globalThis.fetch,
  onStatus = () => {},
  onEvent = () => {},
} = {}) {
  let attempt = 0,
    closed = false,
    timer = 0,
    lastEventAt = 0,
    abort = null;
  const emit = (status, extra = {}) =>
    onStatus({
      status,
      attempt,
      lastEventAt,
      ...extra,
    });
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
  };
  const schedule = () => {
    if (closed) return;
    attempt += 1;
    emit("reconnecting");
    const wait = Math.min(15000, 500 * 2 ** Math.min(attempt, 5));
    timer = setTimeout(connect, wait);
  };
  async function connect() {
    if (closed) return;
    clearTimer();
    abort?.abort();
    abort = new AbortController();
    emit(attempt ? "reconnecting" : "connecting");
    try {
      const response = await fetchImpl(STREAM, {
        credentials: "same-origin",
        headers: { Accept: "text/event-stream" },
        signal: abort.signal,
      });
      if (closed) {
        try {
          await response.body?.cancel();
        } catch {
          /* Already closed. */
        }
        return;
      }
      if (!response.ok || !response.body) {
        emit("disconnected", { httpStatus: response.status });
        schedule();
        return;
      }
      emit("connected");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let sawBytes = false;
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!sawBytes) {
          sawBytes = true;
          attempt = 0;
        }
        lastEventAt = Date.now();
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";
        for (const chunk of chunks) {
          if (!chunk || chunk.startsWith(":")) continue;
          try {
            onEvent(chunk);
          } catch {
            /* Consumer errors must not tear down the stream. */
          }
        }
        emit("connected");
      }
      if (!closed) {
        emit("disconnected");
        schedule();
      }
    } catch (error) {
      if (closed || error?.name === "AbortError") return;
      emit("disconnected");
      schedule();
    }
  }
  return {
    start() {
      closed = false;
      attempt = 0;
      connect();
    },
    stop() {
      closed = true;
      clearTimer();
      abort?.abort();
      emit("disconnected");
    },
  };
}
