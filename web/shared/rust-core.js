let core = null;

export function setRustCore(value) { core = value; }
export function isRustCoreReady() { return core !== null; }

export function rustCore() {
  if (!core) throw new Error("Rust/WASM core must be initialized before creating browser adapters");
  return core;
}

export function decodeRustResult(text) {
  const result = JSON.parse(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
