import "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {protobufFrames} from "../../web/api/protobuf-stream.js";

function body(chunks) {
  let released = false, cancelled = false;
  return {get released() { return released; }, get cancelled() { return cancelled; },
    getReader() { return {
      async read() { return chunks.length ? {value: chunks.shift(), done: false} : {done: true}; },
      async cancel() { cancelled = true; },
      releaseLock() { released = true; },
    }; },
  };
}

test("Rust framing survives split prefixes and payloads", async () => {
  const source = body([Uint8Array.of(0, 0x82), Uint8Array.of(1, 7), new Uint8Array(129).fill(8)]);
  const frames = [];
  for await (const result of protobufFrames(source, {maxFrameBytes: 130})) {
    assert.equal(result.ok, true);
    frames.push(Array.from(result.value));
  }
  assert.deepEqual(frames, [[], [7, ...new Array(129).fill(8)]]);
  assert.equal(source.released, true);
});

test("malformed and truncated streams preserve error kinds and cleanup", async () => {
  for (const [bytes, kind] of [[Uint8Array.of(0x80, 0), "noncanonical_protobuf_length"],
    [Uint8Array.of(2, 1), "truncated_protobuf_stream"], [Uint8Array.of(11), "stream_memory_budget_exceeded"]]) {
    const source = body([bytes]);
    const outcomes = [];
    for await (const result of protobufFrames(source, {maxFrameBytes: 10})) outcomes.push(result);
    assert.equal(outcomes.at(-1).kind, kind);
    assert.equal(source.released, true);
  }
});

test("early consumer return releases Rust state and browser reader", async () => {
  const source = body([Uint8Array.of(1, 7, 1, 8)]);
  for await (const result of protobufFrames(source, {maxFrameBytes: 10})) {
    assert.deepEqual(Array.from(result.value), [7]);
    break;
  }
  assert.equal(source.cancelled, true);
  assert.equal(source.released, true);
  const invalid = [];
  for await (const result of protobufFrames(body([]), {maxFrameBytes: "10"})) invalid.push(result);
  assert.equal(invalid[0].kind, "invalid_stream_configuration");
});
