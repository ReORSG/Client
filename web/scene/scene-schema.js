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

export async function projectScene(wasm, text, name, selectPath, purpose = "runtime") {
  const references = JSON.parse(wasm.scene_file_references(text, name));
  if (!references.ok) return references;
  const paths = Object.create(null);
  for (const reference of references.value) {
    const path = await selectPath(reference);
    (paths[reference.name] ??= Object.create(null))[reference.sha256] = path;
  }
  const result = JSON.parse(wasm.resolve_scene_files(text, name, JSON.stringify(paths), purpose));
  if (purpose === "runtime" && result.ok && result.value.scroll_groups) {
    const names = Object.keys(JSON.parse(text).scroll_groups);
    result.value.scroll_groups = Object.fromEntries(names.map(name => [name, result.value.scroll_groups[name]]));
  }
  return result;
}

export function setSceneIndex(core, index) {
  return JSON.parse(core.call("setIndex", JSON.stringify([index])));
}
