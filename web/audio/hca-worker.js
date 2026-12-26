import initialize, {AdxStream, HcaStream} from "../pkg/reorsg_client.js";

const ready = initialize();
let stream = null;

function openStream({codec, bytes, cachedKey, subkey}) {
  if (codec !== undefined && !["hca", "adx"].includes(codec))
    throw new Error("Unsupported audio codec");
  stream?.free();
  stream = codec === "adx"
    ? new AdxStream(new Uint8Array(bytes))
    : new HcaStream(new Uint8Array(bytes), cachedKey ?? "", subkey ?? 0);
  return {
    sampleRate: stream.sample_rate(),
    channels: stream.channel_count(),
    verifiedKey: stream.verified_key(),
  };
}

function pullStream() {
  if (!stream) throw new Error("HCA stream not open");
  const pcm = stream.pull_pcm();
  return {pcm, eof: stream.finished()};
}

self.onmessage = async event => {
  const {id, type} = event.data;
  try {
    await ready;
    switch (type) {
      case "open":
        self.postMessage({id, ok: true, value: openStream(event.data)});
        break;
      case "pull": {
        const value = pullStream();
        self.postMessage({id, ok: true, value}, [value.pcm.buffer]);
        break;
      }
      case "validate":
        if (!stream) throw new Error("HCA stream not open");
        stream.validate_next_pcm();
        self.postMessage({id, ok: true, value: null});
        break;
      case "reset":
        stream.reset();
        self.postMessage({id, ok: true, value: null});
        break;
      default:
        throw new Error("Unknown audio worker request");
    }
  } catch (error) {
    const detail = String(error?.message ?? error);
    const code = /^(header_invalid|key_not_found|decrypt_failed|pcm_decode_failed):/.exec(detail)?.[1];
    self.postMessage({id, ok: false, error: detail, code});
  }
};
