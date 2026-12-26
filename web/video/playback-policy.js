import {decodeRustResult, rustCore} from "../shared/rust-core.js";

export function playbackPolicy(method,...args) {
  return decodeRustResult(rustCore().video_playback(method, JSON.stringify(args)));
}
