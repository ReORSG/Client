import {playbackPolicy} from "./playback-policy.js";
import {inspectVideoPacket} from "./usm-video-codec.js";

export function createUsmPacketReader({blob, video}, key) {
  const rate = playbackPolicy("rate", video.metadata);
  const codec = video.metadata.mpeg_codec;
  return async index => {
    const packet = video.packets[index];
    const data = new Uint8Array(await blob.slice(packet.start, packet.end).arrayBuffer());
    const {frames, bytes, avc} = inspectVideoPacket(data, key, codec, index, rate);
    if (frames) return {frames};
    return {avc, frames:[{data:bytes, type:avc.key ? "key" : "delta", timestamp:playbackPolicy("timestamp", index, rate)}]};
  };
}
