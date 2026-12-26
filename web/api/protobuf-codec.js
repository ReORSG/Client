import {ok, apiFailure} from "./api-result.js";
import {rustCore} from "../shared/rust-core.js";

export function bigIntAsString(value) {
  return typeof value === "bigint" ? value.toString() : value;
}

export function stringifyApiValue(value) {
  return JSON.stringify(value, (_, item) => bigIntAsString(item));
}

export function publicMethod(method) {
  if (typeof method !== "string") return apiFailure("unknown_public_method");
  return JSON.parse(rustCore().public_method(method));
}

export class ProtobufCodec {
  constructor(wasm) { this.wasm = wasm; }
  method(name) { return publicMethod(name); }
  encode(name, value) {
    try {
      const input = stringifyApiValue(value);
      const result = JSON.parse(this.wasm.encode_public_request(name, input));
      return result.ok ? ok(Uint8Array.from(result.value)) : apiFailure("invalid_api_request");
    } catch {
      return apiFailure("invalid_api_request");
    }
  }
  decode(name, bytes) {
    try {
      const result = JSON.parse(this.wasm.decode_public_response(name, bytes));
      return result.ok ? result : apiFailure("invalid_protobuf");
    } catch {
      return apiFailure("invalid_protobuf");
    }
  }
}
