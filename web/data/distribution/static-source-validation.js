import {ok} from "../../shared/io.js";
import {invalidPublishedData, missingData} from "./distribution-errors.js";

function staticInventoryFailure({dataType, path, error}, unavailable) {
  if (unavailable.has(path)) return unavailable.get(path);
  return error === "missing_required_file"
    ? missingData(dataType, path, error)
    : invalidPublishedData(dataType, path, error);
}

export async function validateStaticSources(wasm, files, unavailable = new Map(), scenePaths = new Set()) {
  const core = new wasm.StaticSourcesCore();
  try {
    for (const [path, bytes] of files) {
      const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const result = JSON.parse(core.insert(path, input));
      if (!result.ok) {
        const error = invalidPublishedData(result.dataType, result.path, result.error);
        if (!scenePaths.has(path)) return error;
        unavailable.set(path, error);
        files.delete(path);
      }
    }
    for (const path of unavailable.keys()) core.declare_missing_scene(path);
    const result = JSON.parse(core.finish());
    if (!result.ok) return staticInventoryFailure(result, unavailable);
    return ok(null);
  } finally {core.free();}
}
