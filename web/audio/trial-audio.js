import {rustCore} from "../shared/rust-core.js";

export async function verifyTrialAudio(data, assets) {
  const {bytes, hash} = await assets.bytes(data.file, {signal:data.signal});
  const stream = new (rustCore().HcaStream)(new Uint8Array(bytes), "", 0);
  try {
    const sampleRate = stream.sample_rate();
    const channels = stream.channel_count();
    stream.validate_next_pcm();
    return {hash, sampleRate, channels};
  } catch (error) {
    if (error === "Invalid worker PCM") throw new Error(error);
    throw error;
  } finally {
    stream.free();
  }
}
