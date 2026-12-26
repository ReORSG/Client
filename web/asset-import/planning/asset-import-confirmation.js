import {assetHash as contentHash} from "../../storage/asset-blob.js";
import {readFile} from "../../storage/asset-operation-journal.js";
import {isManagedAssetPath} from "../../game-data/managed/managed-asset-paths.js";

export async function importReceipt(paths, generationId, hash, group, size) {
  const previous = [];
  for (const path of paths) {
    const file = await readFile(path);
    previous.push([path, await contentHash(file), file?.size ?? null]);
  }
  return {generationId, hash, paths, group, previous, size};
}

export function requireUserAssetDestinations(paths, managed) {
  const collision = paths.find(path => isManagedAssetPath(managed, path));
  if (collision) throw Object.assign(new Error("配布データの保存先には素材を追加できません。 " + collision),
    {supportCode:"ASSET_IMPORT_MANAGED_PATH"});
}

export function confirmedImport(receipt, confirmed) {
  if (JSON.stringify(receipt) !== JSON.stringify(confirmed))
    throw new Error("確認後に辞書・取り込み元または保存先が変更されました。再度確認してください。");
  return new Map(receipt.previous);
}

export function replacesExistingAsset(receipt) {
  return receipt.previous.some(([, hash]) => hash !== null && hash !== receipt.hash);
}
