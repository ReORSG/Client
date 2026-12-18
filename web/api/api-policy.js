import {rustCore} from "../shared/rust-core.js";
import {apiFailure} from "./api-result.js";
import {stringifyApiValue} from "./protobuf-codec.js";

export function apiPolicy(method, ...args) {
  return JSON.parse(rustCore().api_policy(method, stringifyApiValue(args)));
}

export function httpsOrigin(value) {
  try {
    const url = new URL(value);
    const fields = ["protocol", "username", "password", "search", "hash", "pathname", "origin"];
    return apiPolicy("origin", Object.fromEntries(fields.map(key => [key, url[key]])));
  } catch {
    return apiFailure("invalid_api_origin");
  }
}
