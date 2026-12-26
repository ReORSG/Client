import {rustCore} from "../shared/rust-core.js";

export function unmaskVideo(packet, keyHex) {
  if (typeof keyHex !== "string") throw new Error("Invalid USM key representation");
  try { return rustCore().unmask_video(packet, keyHex); }
  catch (error) { throw new Error(String(error)); }
}
