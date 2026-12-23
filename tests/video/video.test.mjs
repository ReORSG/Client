import "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {demuxUsm, utfTable} from "../../web/video/usm-demux.js";
import {vp9Frames, h264Packet, inspectVideoPacket} from "../../web/video/usm-video-codec.js";
import {unmaskVideo} from "../../web/video/usm-video-mask.js";
import {createUsmPacketReader} from "../../web/video/usm-packet-reader.js";
import {UsmPlayer} from "../../web/video/usm-player.js";

test("late USM audio results only release resources from their own playback", async t => {
  const workers = [];
  let player;
  t.after(() => player?.stop());
  const mocks = {
    Worker:class {
      constructor() { workers.push(this); this.starts = 0; }
      postMessage(message) { if (message.type === "start") this.starts++; }
      terminate() {}
    },
    requestAnimationFrame:() => 1,
    cancelAnimationFrame:() => {},
  };
  for (const [name, value] of Object.entries(mocks)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  const blob = new Blob([new Uint8Array([1])]);
  const makeResource = () => ({sampleRate:48000, channels:2, disposed:0, dispose() { this.disposed++; }});
  const audioInfo = {blob, codec:2, sampleRate:48000, channels:2};
  const oldResource = makeResource(), currentResource = makeResource(), abandoned = makeResource();
  let completePlay, completePrepare, audioPlayStarted, audioPrepareStarted;
  const playStarted = new Promise(resolve => { audioPlayStarted = resolve; });
  const prepareStarted = new Promise(resolve => { audioPrepareStarted = resolve; });
  let preparations = 0;
  const audio = {
    context:{currentTime:0}, unlock:async () => {},
    prepareBytes:async () => {
      switch (++preparations) {
        case 1: return oldResource;
        case 2: return new Promise(resolve => { completePrepare = resolve; audioPrepareStarted(); });
        default: return currentResource;
      }
    },
    play:async resource => {
      if (resource === oldResource)
        return new Promise(resolve => { completePlay = resolve; audioPlayStarted(); });
      return {ok:true, playback:currentPlayback};
    },
  };
  const currentPlayback = {stops:0, stop() { this.stops++; }};
  const oldPlayback = {stops:0, stop() { this.stops++; }};
  player = new UsmPlayer(audio, {});
  const open = () => {
    const pending = player.prepare(blob);
    workers.at(-1).onmessage({data:{id:1, ok:true, value:{audio:audioInfo}}});
    return pending;
  };
  await open();
  const oldPlay = player.play();
  await playStarted;
  const oldPrepare = assert.rejects(open(), /cancelled/);
  await prepareStarted;
  await open();
  await player.play();

  completePrepare(abandoned);
  completePlay({ok:true, playback:oldPlayback});
  await Promise.all([oldPrepare, oldPlay]);
  assert.equal(oldPlayback.stops, 1);
  assert.equal(abandoned.disposed, 1);
  assert.equal(currentPlayback.stops, 0);
  assert.equal(currentResource.disposed, 0);
  assert.deepEqual(workers.map(worker => worker.starts), [0, 0, 1]);
});

function table(fields) {
  const entries = Object.entries(fields), strings = new TextEncoder().encode(entries.map(([name]) => name + "\0").join(""));
  const rows = 32 + entries.length * 9, data = new Uint8Array(rows + strings.length), view = new DataView(data.buffer);
  data.set(new TextEncoder().encode("@UTF"));
  view.setUint32(4, data.length - 8); view.setUint16(10, rows - 8);
  view.setUint32(12, rows - 8); view.setUint32(16, data.length - 8);
  view.setUint16(24, entries.length); view.setUint32(28, 1);
  let offset = 0;
  entries.forEach(([name, value], i) => {
    const at = 32 + i * 9; data[at] = 0x34;
    view.setUint32(at + 1, offset); view.setUint32(at + 5, value); offset += name.length + 1;
  });
  data.set(strings, rows); return data;
}
function chunk(tag, type, payload) {
  const bytes = new Uint8Array(32 + payload.length), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode(tag)); view.setUint32(4, bytes.length - 8);
  view.setUint16(8, 24); bytes[15] = type; bytes.set(payload, 32); return bytes;
}

test("Rust demux reads metadata and packet extents through Blob adapter", async () => {
  const metadata = {mpeg_codec:9, width:1280, height:720, framerate_n:60, framerate_d:1};
  const utf = table(metadata);
  assert.deepEqual(utfTable(utf.buffer), metadata);
  const prefix = chunk("CRID", 1, utf), header = chunk("@SFV", 1, utf), packet = chunk("@SFV", 0, Uint8Array.of(0x80));
  const source = await demuxUsm(new Blob([prefix, header, packet]));
  assert.deepEqual(source.video.metadata, metadata);
  assert.equal(source.videoChannels, 1);
  assert.equal(source.audioChannels, 0);
  assert.equal(source.firstMaskedPacket, null);
  const p = source.video.packets[0];
  assert.deepEqual(new Uint8Array(await source.blob.slice(p.start,p.end).arrayBuffer()), Uint8Array.of(0x80));
  assert.deepEqual(await createUsmPacketReader(source, null)(0),
    {frames:[{timestamp:0,type:"key",data:Uint8Array.of(0x80)}]});
  const below = chunk("@SFV", 0, new Uint8Array(0x23f));
  const eligible = chunk("@SFV", 0, new Uint8Array(0x240));
  assert.equal((await demuxUsm(new Blob([prefix, header, below, packet, eligible, eligible]))).firstMaskedPacket, 2);
  await assert.rejects(demuxUsm(new Blob([prefix, header, packet.slice(0,-1)])), /bounds/);
});

test("Rust packet parsers retain byte views and reject malformed headers", () => {
  const data = Uint8Array.of(0x80), frames = vp9Frames(data, 3, 60);
  assert.equal(frames[0].data.buffer, data.buffer);
  assert.equal(frames[0].timestamp, 50000);
  assert.equal(frames[0].type, "key");
  assert.throws(() => vp9Frames(Uint8Array.of(0), 0, 60), /marker/);
  assert.equal(h264Packet(Uint8Array.of(0,0,1,0x67,0x64,0,31)).codec, "avc1.64001f");
  assert.deepEqual(unmaskVideo(data, "0123456789abcdef"), data);
  assert.throws(() => unmaskVideo(data, "invalid"), /key/);
  const masked = new Uint8Array(0x240);
  masked.set(data);
  const key = "0123456789abcdef";
  assert.deepEqual(inspectVideoPacket(masked, key, 9, 3, 60).frames,
    vp9Frames(unmaskVideo(masked, key), 3, 60));
  masked.set([0,0,1,0x67,0x64,0,31]);
  const bytes = unmaskVideo(masked, key);
  assert.deepEqual(inspectVideoPacket(masked, key, 5, 0, 60), {bytes, avc:h264Packet(bytes)});
});
