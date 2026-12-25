// This module is loaded from the verified candidate bytes in an opaque iframe.
// Keep it self-contained so it cannot import Active Build modules or access storage.
const decoder = new TextDecoder("utf-8", {fatal:true});
const BUILD_ID_BYTES = 6;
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

function policy(candidate, method, ...args) {
  return JSON.parse(candidate.asset_policy(method, JSON.stringify(args)));
}

export async function validateCandidateDictionary(candidate, {dictionary, dictionaryManifest, dictionaryFiles, scenes, managedPaths, checkCritical}) {
  const generation = policy(candidate, "dictionaryGeneration", JSON.stringify(dictionary));
  const failure = (path, error) => ({ok:false, dataType:"dictionary", path, error});
  if (!generation.ok) return failure("asset_dictionary_manifest.json", generation.error);
  const manifest = policy(candidate, "storedDictionaryManifest", dictionaryManifest, generation.value);
  if (!manifest.ok) return failure("asset_dictionary_manifest.json", manifest.error);
  const published = policy(candidate, "distributedDictionaryManifest", dictionaryManifest);
  if (!published.ok) return failure("asset_dictionary_manifest.json", published.error);
  const managed = policy(candidate, "assetPathKeys", managedPaths);
  if (!managed.ok) return failure("static_manifest.json", managed.error);
  const knownPaths = new Set(managed.value);
  knownPaths.delete(null);
  const keys = new Set();
  const runtimeIndexes = new Map();
  try {
    for (const entry of published.value.files) {
      const source = dictionaryFiles.get(entry.path);
      if (!source) return failure(entry.path, "missing_required_file");
      const extension = entry.path.split("/")[0];
      let text;
      try { text = decoder.decode(await source.arrayBuffer()); }
      catch { return failure(entry.path, "invalid_utf8"); }
      let index;
      if (["png", "jpg", "hca", "usm", "plist", "exportjson"].includes(extension)) {
        try {
          index = new candidate.SceneReferenceIndex(text, extension, dictionary.dictionary_schema_version);
          runtimeIndexes.set(extension, index);
        } catch (error) { return failure(entry.path, error.message ?? "invalid_runtime_dictionary"); }
      }
      const paths = index?.path_entries
        ? {ok:true, value:JSON.parse(index.path_entries())}
        : policy(candidate, "dictionaryReleasePathEntries", text, extension, dictionary.dictionary_schema_version);
      if (!paths.ok) return failure(entry.path, paths.error);
      for (const [key, path] of paths.value) {
        if (keys.has(key)) return failure(entry.path, "invalid_or_duplicate_dictionary_path");
        if (knownPaths.has(key)) return failure(`./assets/${path}`, "dictionary_managed_path_conflict");
        keys.add(key);
      }
    }
    const bindings = [];
    for (const [name, path, source] of scenes) {
      let text;
      try { text = decoder.decode(await source.arrayBuffer()); }
      catch { return {ok:false, dataType:"scene", path, error:"invalid_utf8"}; }
      const references = JSON.parse(candidate.scene_file_references(text, name));
      if (!references.ok) return {ok:false, dataType:"scene", path, error:references.error};
      const paths = Object.create(null);
      for (const reference of references.value) {
        const extension = reference.name.split(".").at(-1).toLowerCase();
        const index = runtimeIndexes.get(extension);
        const resolved = index && JSON.parse(index.scene_paths(JSON.stringify(reference)));
        if (!resolved?.ok || !resolved.value.length) return failure(reference.name, "dictionary_scene_path_unavailable");
        (paths[reference.name] ??= Object.create(null))[reference.sha256] = resolved.value[0];
      }
      const checked = JSON.parse(candidate.resolve_scene_files(text, name, JSON.stringify(paths), checkCritical ? "critical" : "resources"));
      if (!checked.ok) return {ok:false, dataType:"scene", path, error:checked.error};
      if (checkCritical && !checked.value.ok) return {ok:false, dataType:"scene", path, error:checked.value.error};
      if (checkCritical && checked.value.ok && checked.value.value?.length) bindings.push(name);
    }
    return {ok:true, bindings};
  } finally {
    for (const index of runtimeIndexes.values()) index.free();
  }
}

// Entry point of the existing opaque-frame message protocol.
export async function probeSavedData({moduleBytes, wasm, ...input}) {
  if (self.origin !== "null") return {ok:false, diagnostic:"candidate_validation_origin_invalid"};
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  let diagnostic = "candidate_validation_module_failed";
  let validationBuildId;
  try {
    const candidate = await import(moduleUrl);
    diagnostic = "candidate_validator_wasm_initialize_failed";
    const module = await WebAssembly.compile(wasm);
    const sections = WebAssembly.Module.customSections(module, "reorsg.client_build_id");
    if (sections.length !== 1 || sections[0].byteLength !== BUILD_ID_BYTES)
      return {ok:false, diagnostic:"candidate_validator_identity_missing"};
    const id = new Uint8Array(sections[0]).reduce((value, byte) => value * 256 + byte, 0);
    await candidate.default({module_or_path:module});
    validationBuildId = id;
    if (id !== input.buildId) return {ok:false, diagnostic:"candidate_validator_identity_mismatch", validationBuildId};
    diagnostic = "candidate_validation_failed";
    const result = input.dictionary ? await validateCandidateDictionary(candidate, input) : await validateCandidateSources(candidate, input);
    return {...result, validationBuildId};
  } catch {
    return {ok:false, diagnostic, validationBuildId};
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}
