import {decodeRustResult, rustCore} from "../shared/rust-core.js";

function frameViews(data, metadata) {
  return metadata.map(({start, end, ...frame}) =>
    ({...frame, data: data.subarray(start, end)}));
}

export function vp9Frames(data, frameIndex, rate) {
  return frameViews(data, decodeRustResult(rustCore().vp9_frames(data, frameIndex, rate)));
}
export function h264Packet(data) { return decodeRustResult(rustCore().h264_packet(data)); }

export function inspectVideoPacket(data, key, codec, index, rate) {
  if (key) {
    if (typeof key !== "string") throw new Error("Invalid USM key representation");
    let result;
    try { result = rustCore().inspect_masked_video_packet(data, key, codec, index, rate); }
    catch (error) { throw new Error(String(error)); }
    const [bytes, metadata] = result;
    const info = JSON.parse(metadata);
    return codec === 9 ? {frames:frameViews(bytes, info)} : {bytes, avc:info};
  }
  return codec === 9 ? {frames:vp9Frames(data, index, rate)} : {bytes:data, avc:h264Packet(data)};
}
