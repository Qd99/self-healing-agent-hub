import test from "node:test";
import assert from "node:assert/strict";
import { createEventStream } from "../public/v20/api/sse.js";

function streamFrom(chunks) {
  let index = 0;
  return {
    getReader() {
      return {
        async read() {
          if (index >= chunks.length) return { done: true };
          return { done: false, value: new TextEncoder().encode(chunks[index++]) };
        },
        async cancel() {},
      };
    },
  };
}

test("SSE parser accepts CRLF frames and ignores comment heartbeats", async () => {
  const events = [];
  const statuses = [];
  const stream = createEventStream({
    fetchImpl: async () => ({
      ok: true,
      body: streamFrom([": ping\r\n\r\n", "id: 1\r\ndata: hello\r\n\r\n"]),
    }),
    onEvent: (chunk) => events.push(chunk),
    onStatus: (status) => statuses.push(status.status),
  });
  stream.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  stream.stop();
  assert.deepEqual(events, ["id: 1\ndata: hello"]);
  assert.ok(statuses.includes("connected"));
});

test("SSE stop after a late fetch does not report connected", async () => {
  let release;
  const statuses = [];
  const stream = createEventStream({
    fetchImpl: () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            ok: true,
            body: streamFrom(["id: 1\ndata: late\n\n"]),
          });
      }),
    onStatus: (status) => statuses.push(status.status),
  });
  stream.start();
  stream.stop();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(statuses.at(-1), "disconnected");
  assert.equal(statuses.includes("connected"), false);
});

test("SSE consumer exceptions do not drop later events or force reconnect", async () => {
  const events = [];
  const statuses = [];
  const stream = createEventStream({
    fetchImpl: async () => ({
      ok: true,
      body: streamFrom(["data: one\n\n", "data: two\n\n"]),
    }),
    onEvent: (chunk) => {
      if (chunk.includes("one")) throw new Error("consumer");
      events.push(chunk);
    },
    onStatus: (status) => statuses.push(status.status),
  });
  stream.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(events, ["data: two"]);
  stream.stop();
});
