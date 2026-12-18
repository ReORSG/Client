export function decodeScene(wasm, bytes, name, {fatal = false} = {}) {
  const text = new TextDecoder("utf-8", {fatal}).decode(bytes);
  const result = JSON.parse(wasm.validate_scene(text, name));
  if (result.ok && result.value.scroll_groups) {
    // Preserve the authored registry order across Rust's map serialization.
    const names = Object.keys(JSON.parse(text).scroll_groups);
    result.value.scroll_groups = Object.fromEntries(names.map(name => [name, result.value.scroll_groups[name]]));
  }
  return result;
}

export function decodeCriticalSceneBindings(wasm, bytes, name) {
  const text = new TextDecoder("utf-8").decode(bytes);
  return JSON.parse(wasm.validate_scene_critical_bindings(text, name));
}

export function setSceneIndex(core, index) {
  return JSON.parse(core.call("setIndex", JSON.stringify([index])));
}
