import {ok, apiFailure} from "./api-result.js";
import {rustCore} from "../shared/rust-core.js";

export function cancelStreamReader(reader) {
  return reader.cancel().catch(() => {});
}

// JS owns ReadableStream cancellation; Rust owns framing and its memory budget.
export async function* protobufFrames(body, {signal, maxFrameBytes}) {
  if (!body?.getReader) {
    yield apiFailure("invalid_stream_configuration");
    return;
  }
  let state;
  try { state = new (rustCore().ProtobufFrameDecoder)(maxFrameBytes); }
  catch { yield apiFailure("invalid_stream_configuration"); return; }
  let reader;
  try { reader = body.getReader(); }
  catch (error) { state.free(); throw error; }
  const abort = () => { void cancelStreamReader(reader); };
  let completed = false;
  signal?.addEventListener("abort", abort, {once: true});
  try {
    while (!signal?.aborted) {
      const part = await reader.read();
      if (signal?.aborted) break;
      if (part.done) { completed = true; break; }
      if (!(part.value instanceof Uint8Array)) {
        yield apiFailure("invalid_stream_chunk", {sent: true});
        return;
      }
      try {
        state.set_chunk(part.value);
        while (true) {
          const frame = state.next_frame();
          if (frame === undefined) break;
          yield ok(frame);
        }
      } catch (error) { yield apiFailure(String(error), {sent: true}); return; }
    }
    if (signal?.aborted) yield apiFailure("cancelled", {sent: true});
    else {
      try { state.finish(); }
      catch (error) { yield apiFailure(String(error), {sent: true}); }
    }
  } catch {
    yield apiFailure("stream_read_failed", {sent: true});
  } finally {
    state.free();
    signal?.removeEventListener("abort", abort);
    if (!completed) await cancelStreamReader(reader);
    reader.releaseLock();
  }
}
