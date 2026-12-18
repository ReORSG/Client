import {decodeRustResult, rustCore} from "../shared/rust-core.js";

const CHUNK_HEADER_BYTES = 32;

export function utfTable(buffer) {
  return decodeRustResult(rustCore().usm_utf_table(new Uint8Array(buffer)));
}
export async function demuxUsm(blob) {
  if (!(blob instanceof Blob) || blob.size < CHUNK_HEADER_BYTES) throw new Error("Invalid USM input");
  const core = new (rustCore().UsmDemuxCore)();
  try {
    let at = 0;
    while (at < blob.size) {
      const header = new Uint8Array(await blob.slice(at, at + CHUNK_HEADER_BYTES).arrayBuffer());
      const chunk = decodeRustResult(core.header(header, blob.size));
      if (chunk.metadata) {
        const metadata = new Uint8Array(await blob.slice(chunk.start, chunk.end).arrayBuffer());
        decodeRustResult(core.metadata(metadata));
      }
      at = chunk.next;
    }
    return {blob, ...decodeRustResult(core.finish(blob.size))};
  } finally { core.free(); }
}
