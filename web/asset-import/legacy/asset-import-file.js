import {assetPolicy, opfsDirectory} from "../../shared/io.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {confirmedImport, importReceipt, replacesExistingAsset, requireUserAssetDestinations} from "../planning/asset-import-confirmation.js";
import {dictionaryGenerationChanged, dictionaryPlan} from "../planning/asset-import-dictionaries.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {assetHash as contentHash, writeAssetBlob} from "../../storage/asset-blob.js";
import {managedAssetPathKeys} from "../../game-data/managed/managed-asset-paths.js";
import {replaceImportedAsset} from "./asset-operation-replacement.js";
import {assetPreferences} from "./asset-preferences.js";
import {recordAssetVerification, verificationMetadata} from "../../storage/asset-verification.js";
import {savePendingAsset} from "./pending-asset-storage.js";

export async function importUnderWriterLock({sceneAssets, file, extension, selection = null, pending = null,
  confirmed = null, generation, signal, allowOverwrite, plannedHash, onSaving = () => {},
  readDictionary = ext => sceneAssets.importDictionary(ext), managed}) {
  const root = await opfsDirectory(["cache", "temp", "user_import"], true);
  const name = `source-${await allocateLocalId("operation_id")}`;
  try {
    const {handle, hash} = await writeAssetBlob(root, name, file, signal);
    if (plannedHash !== undefined && plannedHash !== hash)
      throw Object.assign(new Error("The source contents changed after planning"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const snapshot = await handle.getFile();
    if (snapshot.size !== file.size || await contentHash(snapshot, signal) !== hash)
      throw Object.assign(new Error("取り込み元のファイルが変更されました。"), {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const dictionary = await readDictionary(extension);
    const generationId = dictionary?.generationId ?? null;
    if (generation !== undefined && (generation !== generationId ||
        generation !== await sceneAssets.assetImportDictionaryGeneration()))
      throw dictionaryGenerationChanged();
    signal?.throwIfAborted();
    if (selection && (selection.generationId !== generationId || selection.hash !== hash))
      throw Object.assign(new Error("候補表示後に辞書または素材が変更されました。ファイルを再選択してください。"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const match = dictionaryPlan(dictionary, file, hash, selection?.group ?? null);
    if (!match.ok) throw new Error(match.error);
    if (pending) {
      if (pending.generationId !== generationId || pending.hash !== hash
          || !["unmatched", "selection_required"].includes(match.value.status))
        throw new Error("保留の確認後に辞書または素材が変更されました。");
      await validateImportFormat(snapshot, extension);
      signal?.throwIfAborted();
      onSaving();
      return savePendingAsset(snapshot, file.name, hash, pending, signal);
    }
    if (match.value.status !== "matched")
      return {...match.value, generationId, hash};
    const paths = assetPolicy("assetOperationDestinations", match.value.paths.map(path => "./assets/" + path));
    if (!paths.ok) throw new Error(paths.error);
    requireUserAssetDestinations(paths.value, managed ?? await managedAssetPathKeys());
    await validateImportFormat(snapshot, extension);
    const receipt = await importReceipt(paths.value, generationId, hash, selection?.group ?? null, snapshot.size);
    const replaces = replacesExistingAsset(receipt);
    if (!confirmed && replaces && allowOverwrite === false) return {status: "override_disabled"};
    if (!confirmed && replaces)
      return {status: "overwrite_confirmation_required", receipt};
    if (receipt.previous.every(([, previous]) => previous === hash)) {
      const verification = verificationMetadata(await allocateLocalId("import_id"), file.name, generationId, match.value.group);
      await recordAssetVerification(verification, paths.value.map(destination_path =>
        ({destination_path, new_sha256: hash, new_size_bytes: snapshot.size})));
      return {status: "unchanged"};
    }
    const approvedHashes = confirmed ? confirmedImport(receipt, confirmed) : new Map();
    if (replaces && !(allowOverwrite ?? (await assetPreferences()).allow_user_asset_override))
      return {status: "override_disabled"};
    signal?.throwIfAborted();
    onSaving();
    const verification = verificationMetadata(await allocateLocalId("import_id"), file.name, generationId, match.value.group);
    await replaceImportedAsset(paths.value, snapshot, approvedHashes, verification, signal);
    return {status: replaces ? "replaced" : "dictionary_matched", receipt};
  } finally {
    try { await root.removeEntry(name); }
    catch (error) { if (error.name !== "NotFoundError") throw error; }
  }
}
