// This module is loaded from the verified candidate bytes in an opaque iframe.
// Keep it self-contained so it cannot import Active Build modules or access storage.
const decoder = new TextDecoder("utf-8", {fatal:true});
// These CSV parsers own their BOM handling, so retain it during decoding.
const csvDecoder = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});

export async function inspectStaticSource(core, path, source, signal) {
  const json = path.endsWith(".json") || path.endsWith(".webmanifest");
  if (!json && !path.startsWith("assets/scene/")) return {ok:true};
  const bytes = !json ? new Uint8Array() : source instanceof Blob ? await source.arrayBuffer() : source;
  signal?.throwIfAborted();
  return JSON.parse(core.insert(path, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)));
}

export function decodeCatalogText(entry, bytes) {
  const selected = ["formation_csv", "offline_item_csv"].includes(entry.kind) ? csvDecoder : decoder;
  return selected.decode(bytes);
}

async function validateStatic(candidate, files) {
  const core = new candidate.StaticSourcesCore();
  try {
    for (const [path, source] of files) {
      const result = await inspectStaticSource(core, path, source);
      if (!result.ok) return result;
    }
    return JSON.parse(core.finish());
  } finally {
    core.free();
  }
}

async function validateCatalog(candidate, manifest, entries, sources, includeSaveProbeFiles) {
  const files = Object.create(null);
  for (const entry of entries) {
    if (["repository_data", "asset_dictionary", "scene_json"].includes(entry.kind)) continue;
    const path = entry.path.slice(2);
    const source = sources.get(path);
    if (!source) return {ok:false, dataType:"game_assets", path, error:"missing_required_file"};
    const bytes = source instanceof Blob ? await source.arrayBuffer() : source;
    if (entry.kind === "fallback_asset") {
      try {
        const mime = candidate.image_mime(path.split(".").at(-1), new Uint8Array(bytes));
        const bitmap = await createImageBitmap(new Blob([bytes], {type:mime}));
        bitmap.close();
      } catch {
        return {ok:false, dataType:"game_assets", path, error:"fallback_decode_failed"};
      }
    } else {
      try { files[entry.path] = decodeCatalogText(entry, bytes); }
      catch { return {ok:false, dataType:"game_assets", path, error:"invalid_utf8"}; }
    }
  }
  const core = new candidate.GameAssetsCore();
  try {
    const paths = Object.keys(files);
    const result = JSON.parse(core.validate_file_entries(manifest, paths, paths.map(path => files[path])));
    if (!result.ok) return result;
    const features = JSON.parse(core.revision_feature_status(false));
    if (!features.ok) return features;
    return {ok:true, entries, manifest, ...(includeSaveProbeFiles && {files})};
  } finally {
    core.free();
  }
}

export async function validateCandidateSources(candidate, {manifestText, buildId, files, includeSaveProbeFiles}) {
  const identity = JSON.parse(candidate.asset_policy("distributedBuildManifest", JSON.stringify([manifestText])));
  if (!identity.ok || identity.value.client_build_id !== buildId)
    return {ok:false, dataType:"manifest", path:"static_manifest.json", error:identity.error ?? "client_build_id_mismatch"};
  const generation = identity.value;
  const projection = JSON.parse(candidate.asset_policy("projectBuildMetadata", JSON.stringify([generation])));
  if (!projection.ok) return {ok:false, dataType:"manifest", path:"static_manifest.json", error:projection.error};
  const {source, inventory} = projection.value;
  const encoder = new TextEncoder();
  files.set("game_assets_source.json", encoder.encode(source));
  files.set("game_assets_manifest.json", encoder.encode(inventory));
  const validated = await validateStatic(candidate, files);
  if (!validated.ok) return validated;
  const parsed = JSON.parse(candidate.plan_managed_assets(inventory, JSON.stringify(generation.files)));
  if (!parsed.ok) return {ok:false, dataType:"game_assets", path:"game_assets_manifest.json", error:parsed.error};
  const {files:entries, plan} = parsed.value;
  if (plan.firstMismatch !== null && plan.firstMismatch !== undefined)
    return {ok:false, dataType:"game_assets", path:entries[plan.firstMismatch].path, error:"managed_manifest_mismatch"};
  return validateCatalog(candidate, inventory, entries, files, includeSaveProbeFiles);
}

// Entry point of the existing opaque-frame message protocol.
export async function probeSavedData({moduleBytes, wasm, ...input}) {
  if (self.origin !== "null") return {ok:false, diagnostic:"candidate_validation_origin_invalid"};
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  let diagnostic = "candidate_validation_module_failed";
  try {
    const candidate = await import(moduleUrl);
    await candidate.default({module_or_path:wasm});
    diagnostic = "candidate_validation_failed";
    return await validateCandidateSources(candidate, input);
  } catch {
    return {ok:false, diagnostic};
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}
