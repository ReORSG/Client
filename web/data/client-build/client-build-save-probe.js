function checked(response) {
  const result = JSON.parse(response);
  if (!result.ok) throw new Error("Candidate rejected persisted data");
  return result.value;
}

function validateSavedCatalog(catalog, manifest, files) {
  // The candidate can provide either generation of the catalog interface.
  if (typeof catalog.validate_file_entries !== "function")
    return catalog.validate(manifest, JSON.stringify(files));
  const paths = Object.keys(files).filter(path => files[path] !== undefined);
  return catalog.validate_file_entries(manifest, paths, paths.map(path => files[path]));
}

export async function probeSavedData({moduleBytes, wasm, saved, manifest, files} = {}) {
  if (self.origin !== "null") return {ok:false};
  const moduleUrl = URL.createObjectURL(new Blob([moduleBytes], {type:"text/javascript"}));
  try {
    const candidate = await import(moduleUrl);
    await candidate.default({module_or_path:wasm});
    checked(candidate.local_deletion("guard", JSON.stringify([saved.control, null])));
    const catalog = new candidate.GameAssetsCore();
    try {
      checked(validateSavedCatalog(catalog, manifest, files));
      checked(catalog.revision_feature_status());
      if (saved.state !== undefined) {
        const state = JSON.stringify(saved.state);
        for (const operation of ["economyInventory", "latestGachaReceipt", "pendingReward"])
          checked(candidate.quest_storage(state, operation, "[]"));
        checked(catalog.home_progress(state, []));
      }
      if (saved.party !== null) checked(catalog.party(saved.party));
      if (saved.characterDisplay != null) checked(candidate.character_display_selections(saved.characterDisplay));
      if (saved.enemyDisplay != null) checked(candidate.enemy_display_selections(saved.enemyDisplay));
    } finally {
      catalog.free();
    }
    return {ok:true};
  } catch (error) {
    return {ok:false, errorType:error.name};
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}
