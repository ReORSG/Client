import {boundary} from "../../shared/io.js";
import {userError} from "../../shared/user-error.js";
import {countImportDirectory, selectedFiles} from "./input/asset-import-directory.js";
import {readZipEntries, withZipEntry} from "./input/asset-import-zip.js";
import {repairCommittedImportedAssets} from "./asset-operation-recovery.js";

export function installAssetRepairControls({
  message, repairPickers, repairFilePicker, repairFileInput, repairFolderPicker, repairFolderInput,
  repairZipPicker, repairZipInput, canRepair, getRepairAssets, setImporting, onRestored,
}) {
  async function repairSelection(scan) {
    if (!canRepair()) return;
    setImporting(true);
    for (const picker of repairPickers) picker.disabled = true;
    message.textContent = "選んだ素材を照合しています…";
    const signal = new AbortController().signal;
    const restored = await boundary(async () => repairCommittedImportedAssets(getRepairAssets(), await scan(signal),
      ({name, paths, damaged, sha256}) => window.confirm([
        `「${name}」の破損したコピーを退避し、選んだファイルで修復しますか？`,
        `照合済み SHA-256 ${sha256}`, ...paths.map(path => damaged.includes(path) ? `${path}（退避して修復）` : path),
      ].join("\n")), {signal}));
    setImporting(false);
    for (const picker of repairPickers) picker.disabled = false;
    if (restored.ok) await onRestored();
    else message.textContent = userError(restored.code ?? "ASSET_REPAIR_FAILED",
      `素材を復元できませんでした。\n${restored.error}`);
  }

  repairFilePicker.addEventListener("click", () => {
    if (canRepair()) repairFileInput.click();
  });
  repairFileInput.addEventListener("change", () => {
    const file = repairFileInput.files[0];
    repairFileInput.value = "";
    if (file) void repairSelection(() => selectedFiles([file]));
  });
  repairFolderPicker.addEventListener("click", async () => {
    if (!canRepair()) return;
    if (typeof window.showDirectoryPicker !== "function") {
      repairFolderInput.click();
      return;
    }
    try {
      const directory = await window.showDirectoryPicker({mode:"read"});
      await repairSelection(signal => countImportDirectory(directory, signal));
    } catch (error) {
      if (error.name !== "AbortError") message.textContent = userError("ASSET_IMPORT_FOLDER_OPEN_FAILED",
        "フォルダーを開けませんでした。", error);
    }
  });
  repairFolderInput.addEventListener("change", () => {
    const files = [...repairFolderInput.files];
    repairFolderInput.value = "";
    if (files.length) void repairSelection(() => selectedFiles(files));
  });
  repairZipPicker.addEventListener("click", () => {
    if (canRepair()) repairZipInput.click();
  });
  repairZipInput.addEventListener("change", () => {
    const archive = repairZipInput.files[0];
    repairZipInput.value = "";
    if (archive) void repairSelection(async signal =>
      (await readZipEntries(archive, signal)).map(location => ({size:location.entry.uncompressed,
        useFile:use => withZipEntry(archive, location, signal, use)})));
  });
}
