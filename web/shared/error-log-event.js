const diagnosticToken = /^[a-z][a-z0-9_]{0,63}$/;
const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/;
const exceptionNames = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "RuntimeError",
  "CompileError", "LinkError", "DOMException", "AbortError", "NotAllowedError", "NotFoundError",
  "NotSupportedError", "QuotaExceededError", "SecurityError", "InvalidStateError",
  "NetworkError", "DataError", "OperationError", "UnknownError", "ConstraintError",
  "InvalidModificationError", "NoModificationAllowedError", "TransactionInactiveError"]);
const hash = /^[0-9a-f]{64}$/;
const hexCommit = /^[0-9a-f]{40}$/;
const messages = {
  animation_dependency_missing:"An animation dependency was not resolved in the active asset dictionaries.",
  animation_dependency_ambiguous:"More than one animation dependency matches the authored reference.",
  animation_dependency_invalid:"The animation dependency reference or its dictionary is invalid.",
  animation_plist_invalid:"The referenced animation plist is neither a supported atlas nor a particle configuration.",
  animation_atlas_invalid:"The referenced animation atlas failed validation.",
  animation_particle_invalid:"The referenced animation particle configuration failed validation.",
  invalid_operation_session:"The saved local operation session record is invalid.",
  operation_session_changed:"The local operation session is no longer active for this request.",
  operation_session_inactive:"The saved local operation session is idle or draining.",
  operation_session_owner_changed:"The local operation session owner or generation has changed.",
  operation_session_expired:"The local operation session inactivity deadline has elapsed.",
  operation_session_unbound:"The client has not acquired a local operation session.",
  operation_session_clock_reversed:"The device clock is earlier than the last saved session observation.",
  client_build_id_mismatch:"The startup document Build ID differs from the static distribution manifest Build ID.",
  client_build_manifest_conflict:"The published manifest differs from the verified manifest for the same Build ID.",
  candidate_startup_interrupted:"The candidate startup was interrupted before confirmation and the previous Build was restored.",
  candidate_title_asset_missing:"The candidate Build title requires a local asset that is missing.",
  candidate_trial_module_graph_failed:"The candidate Build module graph could not be installed in the trial frame.",
  candidate_trial_wasm_module_failed:"The candidate Build WASM JavaScript module could not be loaded.",
  candidate_trial_wasm_initialize_failed:"The candidate Build WASM binary could not be initialized.",
  candidate_trial_renderer_module_failed:"The candidate Build title renderer module could not be loaded.",
  candidate_scene_index_invalid:"The candidate Build Scene index could not be initialized.",
  candidate_title_renderer_initialize_failed:"The candidate Build title renderer could not be initialized.",
  candidate_title_scene_prepare_failed:"The candidate Build title Scene could not be prepared or committed.",
  raw_manifest_hash_mismatch:"The stored manifest bytes do not match the SHA-256 recorded for the active distribution.",
  invalid_active_reference:"The saved active distribution reference has an invalid format.",
  missing_published_manifest:"The server did not provide the startup distribution manifest.",
  revision_changed_during_download:"The candidate manifest changed between discovery and download.",
  invalid_json:"Distribution data could not be decoded or parsed as valid JSON.",
  invalid_static_manifest_identity:"The static manifest schema, Build ID, or file list is invalid.",
  invalid_static_manifest_entry:"A static manifest file entry failed validation or is out of order.",
  invalid_static_manifest_path:"A static manifest path is invalid.",
  missing_cached_file:"A required file is missing from the active distribution cache.",
  size_mismatch:"The received file size differs from its expected size.",
  hash_mismatch:"The received file SHA-256 differs from its expected digest.",
  size_or_hash_mismatch:"The size or SHA-256 of the file differs from its published metadata.",
  json_size_limit_exceeded:"The static manifest exceeds the permitted size.",
  duplicate_id:"A Master record ID occurs more than once.",
  display_model_fingerprint_changed:"The selected display model no longer matches the verified structure fingerprint.",
  display_model_animation_unavailable:"The selected display model or one of its animation dependencies could not be loaded.",
  display_model_armature_missing:"The selected Armature is not present in the verified display model.",
  display_model_selection_unreadable:"The saved display model selection could not be read or validated.",
  scene_audio_preparation_failed:"The requested Scene audio could not be prepared. The Scene action can continue.",
  character_name_collection_unreadable:"The local character name collection could not be read as UTF-8. Character IDs remain available.",
  voice_reference_missing:"The numbered character voice was absent from the verified audio dictionary.",
  voice_dictionary_unavailable:"The audio dictionary could not be used to prepare the character voice.",
  voice_asset_missing:"The character voice was registered, but its local audio file was unavailable.",
  voice_decode_failed:"The character voice could not be decoded and will be silent.",
  header_invalid:"The audio file header is invalid.",
  key_not_found:"No supported decryption key could be found for the audio file.",
  decrypt_failed:"The audio file could not be decrypted.",
  pcm_decode_failed:"The audio file could not be decoded to PCM.",
  overlapping_scene_controls:"More than one active Scene control matched the pointer.",
  scene_control_unavailable:"The Scene control is visible but is not available for input.",
};

const atlasValidationErrors = new Map([
  ["Invalid image source arguments", "invalid_atlas_arguments"],
  ["Invalid plist source", "invalid_atlas_source"],
  ["Unsafe external atlas reference", "invalid_atlas_texture_reference"],
  ["Invalid atlas texture", "invalid_atlas_texture"],
  ["Invalid embedded atlas image", "invalid_embedded_atlas_image"],
  ["External atlas reference is unresolved or ambiguous", "unresolved_atlas_texture"],
  ["Plist is not a sprite atlas", "missing_atlas_frames"],
  ["Empty atlas", "empty_atlas"],
  ["Duplicate or unnamed atlas frame", "duplicate_or_unnamed_atlas_frame"],
  ["Invalid atlas frame bounds", "invalid_atlas_frame_bounds"],
  ["Atlas frame limit exceeded", "atlas_frame_limit_exceeded"],
  ["Unsafe external atlas page reference", "invalid_atlas_page_reference"],
  ["Empty gzip embedded texture", "empty_gzip_atlas_texture"],
  ["Invalid gzip embedded texture", "invalid_gzip_atlas_texture"],
]);
const hcaHeaderErrors = new Map([
  ["header_invalid: Invalid HCA header", "invalid_hca_header"],
  ["header_invalid: HCA sample rate is not 22050 Hz", "unsupported_hca_sample_rate"],
  ["header_invalid: HCA sample rate is zero", "invalid_hca_sample_rate"],
  ["header_invalid: HCA channel count is not one or two", "unsupported_hca_channel_count"],
  ["header_invalid: HCA has no frames", "empty_hca_frames"],
  ["header_invalid: Truncated HCA", "truncated_hca"],
]);
function safePath(value) {
  if (typeof value !== "string") return undefined;
  const relative = value.replace(/^\.\//, "");
  if ([".cache/quest.json", ".cache/quest.previous.json", "settings/quest_party.json",
    "settings/character_display_selections.json", "settings/enemy_display_selections.json"].includes(relative)) return relative;
  if (relative.length > 260 || !/^[a-zA-Z0-9_./ -]+$/.test(relative) ||
      relative.split("/").some(part => !part || part.startsWith("."))) return undefined;
  // Only distribution and validated application paths are eligible.
  return /^(?:assets\/(?:scene|data|quest|gacha|dict|fallback_assets)\/|pkg\/|game\/)/.test(relative) ||
    /^(?:api|audio|data|economy|graphics|quest|scene|shared|video)\/[a-zA-Z0-9_./-]+\.(?:js|css)$/.test(relative) ||
    /^(?:dictionaries\/[1-9][0-9]{0,15}\/)?(?:asset_dictionary_manifest\.json|(?:css|exportjson|hca|html|jpg|js|json|otf|plist|png|ttc|ttf|usm)\/assets_dict\.json)$/.test(relative) ||
    /^builds\/[1-9][0-9]{0,15}\/static_manifest\.json$/.test(relative) ||
    /^(?:index\.html|app\.js|startup\.js|sw\.js|build-state\.js|config\.cfg|static_manifest\.json|runtime_config\.json|game_assets_source\.json|game_assets_manifest\.json|asset_dictionary_sha256\.json)$/.test(relative)
    ? relative : undefined;
}

function safeRuntimeAssetPath(value) {
  if (typeof value !== "string") return undefined;
  const relative = value.replace(/^\.\//, "");
  if (relative.length > 260 || !relative.startsWith("assets/") ||
      relative.split("/").some(part => !part || part.startsWith(".")) ||
      !/^[a-zA-Z0-9_./ ()-]+\.(?:png|jpg|hca|usm|plist|exportjson|html|css|js|json|otf|ttc|ttf)$/i.test(relative))
    return undefined;
  return relative;
}

function contextOf(detail) {
  const context = {};
  const path = safePath(detail?.path) ?? (detail?.diagnostic === "candidate_title_asset_missing" ||
      ["resolve_animation_dependency", "classify_animation_plist", "prepare_animation_plist", "prepare_audio", "play_audio"].includes(detail?.stage)
    ? safeRuntimeAssetPath(detail.path) : undefined);
  if (path) context.path = path;
  for (const key of ["scene_reference", "animation_path"]) {
    const path = safeRuntimeAssetPath(detail?.[key]);
    if (path) context[key] = path;
  }
  if (typeof detail?.dependency_reference === "string") {
    const reference = detail.dependency_reference.replaceAll("\\", "/").replace(/^\.\//, "");
    if (reference.length <= 260 && /^[a-zA-Z0-9_./ ()-]+$/.test(reference) &&
        reference.split("/").every(part => part && !part.startsWith(".")))
      context.dependency_reference = reference;
  }
  const candidatePath = safePath(detail?.candidate_path);
  if (candidatePath) context.candidate_path = candidatePath;
  for (const key of ["diagnostic", "candidate_diagnostic", "stage", "data_type", "source", "ready", "api", "master_kind", "sw_state", "validation_build_identity"]) {
    if (typeof detail?.[key] === "string" && diagnosticToken.test(detail[key])) context[key] = detail[key];
  }
  if (["asset-storage-owner", "asset-storage-io", "offline-economy-write", "reorsg-quest-run", "reorsg-quest-party",
    "reorsg-client-build-check", "reorsg-bootstrap-install"].includes(detail?.storage_lock)) context.storage_lock = detail.storage_lock;
  for (const key of ["origin_scene", "scene"]) {
    const name = detail?.[key];
    if (typeof name === "string" && name.length <= 120 && /^(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*$/.test(name) && name.split("/").at(-1) !== "scene_index") context[key] = name;
  }
  if (typeof detail?.reference === "string" &&
      /^(?:background|animation|bgm|se|ui\.(?:image|button|toggle button|window))\.[a-zA-Z0-9_() -]{1,64}$/.test(detail.reference))
    context.reference = detail.reference;
  if (typeof detail?.voice_reference === "string" &&
      /^voice\/(?:vo_char|prologue_char)_[0-9]{4,10}_[0-9]{3,10}_hca\.hca$/.test(detail.voice_reference))
    context.voice_reference = detail.voice_reference;
  for (const key of ["expected_size", "actual_size", "http_status", "expected_build_id", "actual_build_id", "validation_build_id",
    "expected_dictionary_version", "actual_dictionary_version", "quest_id", "wave", "run_id", "operation_id",
    "id", "scene_id", "request_id", "line", "count", "quota", "usage", "elapsed_ms", "timeout_ms",
    "gl_error", "framebuffer_width", "framebuffer_height", "texture_width", "texture_height"]) {
    if (Number.isSafeInteger(detail?.[key]) && detail[key] >= 0) context[key] = detail[key];
  }
  for (const key of ["expected_sha256", "actual_sha256", "manifest_sha256", "active_manifest_sha256", "active_revision"]) {
    if (typeof detail?.[key] === "string" && hash.test(detail[key])) context[key] = detail[key];
  }
  if (typeof detail?.game_assets_commit === "string" && hexCommit.test(detail.game_assets_commit))
    context.game_assets_commit = detail.game_assets_commit;
  for (const key of ["has_active", "old_active_usable", "redownload"]) {
    if (typeof detail?.[key] === "boolean") context[key] = detail[key];
  }
  if (Array.isArray(detail?.occurrences)) {
    context.occurrences = detail.occurrences.flatMap(position => {
      const relative = safePath(position?.path);
      return relative && Number.isSafeInteger(position.line) && position.line > 0
        ? [{path:relative, line:position.line}] : [];
    });
  }
  if (Array.isArray(detail?.master_diagnostics)) {
    context.master_diagnostics = detail.master_diagnostics.flatMap(group => {
      if (!["duplicate_id", "invalid_csv"].includes(group?.code)) return [];
      return [contextOf({diagnostic:group.code, master_kind:group.master?.toLowerCase(),
        path:group.path, id:group.id, count:group.count, actual_sha256:group.sha256,
        occurrences:group.positions?.map(position => ({path:position.path ?? group.path, line:position.line}))})];
    });
  }
  return context;
}

function exceptionKind(error) {
  return exceptionNames.has(error?.name) ? error.name : "Error";
}

function safeStack(stack, origin) {
  if (typeof stack !== "string" || !origin) return "";
  const frames = [];
  for (const match of stack.matchAll(/https?:\/\/[^\s()]+/g)) {
    if (frames.length === 20) break;
    const frame = /^(.*):(\d+):(\d+)$/.exec(match[0]);
    if (!frame) continue;
    try {
      const url = new URL(frame[1]);
      const module = /(?:^|\/)(((?:api|audio|data|economy|graphics|pkg|quest|scene|shared|video)\/[a-z0-9_/.-]+\.js)|(?:app|startup|sw)\.js)$/.exec(url.pathname);
      if (url.origin === origin && module)
        frames.push(`${module[1]}:${frame[2]}:${frame[3]}`);
    } catch { /* No diagnostic location can be verified. */ }
  }
  return frames.join("\n");
}

export function createErrorEvent(code, {component, operation, detail, exception, document, origin, activeClientIdentity}) {
  const context = contextOf(detail);
  let localAssetPath = ["ASSET_LOCAL_MISSING", "ASSET_LOCAL_HASH_MISMATCH"].includes(code)
    ? safeRuntimeAssetPath(detail?.path) : undefined;
  const kind = exceptionKind(exception);
  const causes = [];
  for (let cause = exception; cause != null && causes.length < 8; cause = cause.cause) {
    const name = exceptionKind(cause);
    if (cause.supportCode === "ASSET_LOCAL_MISSING" || cause.supportCode === "ASSET_LOCAL_HASH_MISMATCH") {
      const path = safeRuntimeAssetPath(cause.assetPath);
      if (path) localAssetPath = path;
      context.stage ??= cause.supportCode === "ASSET_LOCAL_MISSING" ? "read_local_asset" : "verify_local_asset";
    }
    if (cause.supportCode === "LOCAL_OPERATION_SESSION_INVALID") {
      const session = contextOf(cause.logContext);
      if (session.stage) context.stage ??= session.stage;
      if (session.diagnostic) context.diagnostic ??= session.diagnostic;
    }
    if (["resolve_animation_dependency", "classify_animation_plist", "prepare_animation_plist"].includes(cause.logContext?.stage)) {
      const dependency = contextOf(cause.logContext);
      for (const key of ["stage", "diagnostic", "animation_path", "dependency_reference"])
        if (dependency[key]) context[key] ??= dependency[key];
      localAssetPath ??= safeRuntimeAssetPath(cause.assetPath) ?? dependency.animation_path;
    }
    const atlasDiagnostic = atlasValidationErrors.get(cause.message);
    if (atlasDiagnostic) context.atlas_diagnostic ??= atlasDiagnostic;
    const hcaDiagnostic = hcaHeaderErrors.get(cause.message);
    if (hcaDiagnostic) context.audio_diagnostic ??= hcaDiagnostic;
    causes.push({type:name, message:atlasDiagnostic || hcaDiagnostic ? cause.message : `${name} reported by the runtime`});
  }
  if (code === "CLIENT_BUILD_UPDATE_FAILED" && (detail?.stage === "verify_candidate_startup" || detail?.stage?.startsWith("candidate_")))
    localAssetPath ??= safeRuntimeAssetPath(detail.path);
  if (localAssetPath) context.path = localAssetPath;
  const rawId = document?.querySelector('meta[name="client-build-id"]')?.content;
  const buildId = Number(rawId);
  const supportCode = errorCode.test(code ?? "") ? code : undefined;
  if (supportCode) context.support_code = supportCode;
  const internalCode = context.diagnostic ?? supportCode ?? kind;
  return {
    schema_version:1, timestamp_utc:new Date().toJSON() ?? "", level:"ERROR", event_id:crypto.randomUUID(),
    client_version:activeClientIdentity?.clientVersion ?? "",
    client_build_id:activeClientIdentity?.buildId ?? (Number.isSafeInteger(buildId) && buildId > 0 ? buildId : 0),
    component, operation, error_code:internalCode,
    message:Object.hasOwn(messages, context.diagnostic) ? messages[context.diagnostic]
      : `${component} / ${operation}: ${context.diagnostic ?? internalCode}${context.path ? " (" + context.path + ")" : ""}`,
    context, causes, stack:safeStack(exception?.stack, origin),
  };
}
