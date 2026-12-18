import {userError} from "../../shared/user-error.js";
import {resolvePendingAsset} from "./asset-operation-recovery.js";
import {generation as deletionGeneration} from "../storage/offline-store.js";

export async function reconcilePendingAsset(sceneAssets, id, name, {chooseImportGroup, importResult}) {
  try {
    const options = {sceneAssets, id, deletionGeneration: await deletionGeneration()};
    let group = null;
    let result = await resolvePendingAsset(options);
    if (result.status === "selection_required") {
      group = await chooseImportGroup(name, result.groups);
      if (group === null) return false;
      result = await resolvePendingAsset({...options, group});
    }
    importResult.hidden = false;
    if (result.status !== "matched_pending_confirmation") {
      importResult.textContent = `${name}：${userError("PENDING_ASSET_NO_DESTINATION",
        "この素材に対応する保存先が見つかりませんでした。", result.status)}`;
      return false;
    }
    const destinations = result.receipt.previous.map(([path, hash]) =>
      hash !== null && hash !== result.receipt.hash ? `${path}（上書き）` : path);
    const confirmation = `${name} を次の保存先へ追加しますか？\n${destinations.join("\n")}`;
    if (!window.confirm(confirmation)) return false;
    const saved = await resolvePendingAsset({...options, group, confirmed: result.receipt});
    if (saved.status !== "dictionary_matched") throw new Error("確認後に辞書の照合結果が変わりました。");
    importResult.textContent = `${name}：保存しました。表示や再生はまだ確認できていません。`;
    return true;
  } catch (error) {
    importResult.hidden = false;
    importResult.textContent = userError("PENDING_ASSET_RESOLVE_FAILED", "保留中の素材を追加できませんでした。", error);
    return false;
  }
}
