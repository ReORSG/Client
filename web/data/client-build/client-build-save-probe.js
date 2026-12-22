const BUILD_ID_BYTES = 6;

function checked(response) {
  const result = JSON.parse(response);
  if (!result.ok) throw new Error("Candidate rejected persisted data");
  return result.value;
}

function validateSavedCatalog(catalog, manifest, files) {
  const paths = Object.keys(files).filter(path => files[path] !== undefined);
  return catalog.validate_file_entries(manifest, paths, paths.map(path => files[path]));
}

export async function probeSavedData({moduleBytes, wasm, saved, manifest, files, buildId} = {}) {
  if (self.origin !== "null") return {ok:false, diagnostic:"save_probe_origin_invalid"};
  let diagnostic = "save_probe_module_failed";
  let validationBuildId;
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  try {
    const candidate = await import(moduleUrl);
    diagnostic = "save_probe_wasm_initialize_failed";
    const module = await WebAssembly.compile(wasm instanceof Blob ? await wasm.arrayBuffer() : wasm);
    const sections = WebAssembly.Module.customSections(module, "reorsg.client_build_id");
    if (sections.length !== 1 || sections[0].byteLength !== BUILD_ID_BYTES)
      return {ok:false, diagnostic:"save_probe_validator_identity_missing"};
    const id = new Uint8Array(sections[0]).reduce((value, byte) => value * 256 + byte, 0);
    await candidate.default({module_or_path:module});
    validationBuildId = id;
    if (id !== buildId) return {ok:false, diagnostic:"save_probe_validator_identity_mismatch", validationBuildId};
    diagnostic = "save_probe_deletion_control_invalid";
    checked(candidate.local_deletion("guard", JSON.stringify([saved.control, null])));
    diagnostic = "save_probe_catalog_invalid";
    const catalog = new candidate.GameAssetsCore();
    try {
      checked(validateSavedCatalog(catalog, manifest, files));
      checked(catalog.revision_feature_status());
      if (saved.state !== undefined) {
        const state = JSON.stringify(saved.state);
        for (const [operation, failure] of [
          ["economyInventory", "save_probe_inventory_invalid"],
          ["latestGachaReceipt", "save_probe_gacha_receipt_invalid"],
          ["pendingReward", "save_probe_pending_reward_invalid"],
        ]) {
          diagnostic = failure;
          checked(candidate.quest_storage(state, operation, "[]"));
        }
        diagnostic = "save_probe_home_progress_invalid";
        checked(catalog.home_progress(state, []));
      }
      if (saved.party !== null) {
        diagnostic = "save_probe_quest_placement_invalid";
        checked(candidate.validate_saved_quest_placement(saved.party));
      }
      if (saved.characterDisplay != null) {
        diagnostic = "save_probe_character_display_invalid";
        checked(candidate.character_display_selections(saved.characterDisplay));
      }
      if (saved.enemyDisplay != null) {
        diagnostic = "save_probe_enemy_display_invalid";
        checked(candidate.enemy_display_selections(saved.enemyDisplay));
      }
    } finally {
      catalog.free();
    }
    return {ok:true, validationBuildId};
  } catch (error) {
    return {ok:false, diagnostic, errorType:error.name, validationBuildId};
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}
