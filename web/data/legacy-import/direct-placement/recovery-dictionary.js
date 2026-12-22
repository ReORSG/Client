import {rustCore} from "../../../shared/rust-core.js";
import {isManagedAssetPath, managedAssetPathKeys} from "../../managed-assets/managed-asset-paths.js";

export async function checkRecoveryDictionary(sceneAssets, batch, items) {
  const indexes = new Map();
  const managed = await managedAssetPathKeys();
  try {
    for (const [index, item] of items.entries()) {
      const extension = item.original_filename.split(".").at(-1).toLowerCase();
      let lookup = indexes.get(extension);
      if (!lookup) {
        const dictionary = await sceneAssets.importDictionary(extension);
        if (dictionary?.generationId !== batch.dictionary_generation_id)
          throw new Error("直接配置時の辞書世代を確認できません。");
        lookup = new (rustCore().AssetImportIndex)(dictionary.text, extension, dictionary.schema);
        indexes.set(extension, lookup);
      }
      const plan = batch.items[index];
      const match = plan.mode === "direct"
        ? JSON.parse(lookup.preflight(JSON.stringify([item.original_filename, item.size_bytes])))
        : JSON.parse(lookup.plan(JSON.stringify([item.original_filename, item.size_bytes,
          plan.entries[0].new_sha256, plan.candidate_group_sha256])));
      const allowed = match.ok && match.value.status === "matched" &&
        match.value.paths.length === plan.entries.length &&
        (match.value.group ?? null) === plan.candidate_group_sha256;
      if (!allowed || plan.entries.some(({destination_path:path}) =>
        !match.value.paths.includes(path.slice(9)) || isManagedAssetPath(managed, path)))
        throw new Error("直接配置の保存先を辞書で確認できません。");
    }
  } finally {
    for (const index of indexes.values()) index.free();
  }
}
