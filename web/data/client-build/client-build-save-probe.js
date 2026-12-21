function checked(response) {
  const result = JSON.parse(response);
  if (!result.ok) throw new Error("Candidate rejected persisted data");
  return result.value;
}

function validateSavedCatalog(catalog, manifest, files) {
  const paths = Object.keys(files).filter(path => files[path] !== undefined);
  return catalog.validate_file_entries(manifest, paths, paths.map(path => files[path]));
}

export async function probeSavedData({moduleBytes, wasm, saved, manifest, files} = {}) {
  if (self.origin !== "null") return {ok:false, diagnostic:"save_probe_origin_invalid"};
  let diagnostic = "save_probe_module_failed";
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  try {
    const candidate = await import(moduleUrl);
    await candidate.default({module_or_path:wasm});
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
    return {ok:true};
  } catch (error) {
    return {ok:false, diagnostic, errorType:error.name};
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}
