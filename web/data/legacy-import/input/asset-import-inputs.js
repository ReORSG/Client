import {userError} from "../../../shared/user-error.js";
import {countImportDirectory, selectedFiles} from "./asset-import-directory.js";
import {streamZipEntry} from "./asset-import-zip.js";

function folderSelection(directory) {
  const canMove = typeof directory.requestPermission === "function"
    && typeof directory.queryPermission === "function" && typeof directory.removeEntry === "function";
  return {
    name: directory.name, kind: "folder",
    requestMove: canMove ? () => directory.requestPermission({mode: "readwrite"}) : null,
    async scan(signal, onFound) {
      try {
        return await countImportDirectory(directory, signal, onFound);
      } catch (error) {
        signal.throwIfAborted();
        throw Object.assign(new Error("Could not enumerate files in the selected folder", {cause: error}),
          {supportCode: "ASSET_IMPORT_FOLDER_READ_FAILED"});
      }
    },
  };
}

function zipSelection(archive) {
  return {
    name: archive.name, kind: "zip",
    async scan(signal, onFound, reader) {
      const entries = await reader.zip(archive, signal, onFound);
      return entries.map(location => {
        const {path, uncompressed: size} = location.entry;
        const name = path.split("/").at(-1);
        return {
          name, size, path, useFile: use => reader.withZipEntry(archive, location, signal, use),
          openDirect: () => ({name, size,
            streamChunks: (inputSignal, use) => streamZipEntry(archive, location, inputSignal, use)}),
        };
      });
    },
  };
}

export function installAssetImportInputs({
  recoveryFilePicker, recoveryFiles, recoveryFolder, recoveryFolderInput,
  recoveryZip, recoveryZipInput, importResult, stageAssetSelection,
}) {
  async function selectRecoveryFolder() {
    if (typeof window.showDirectoryPicker !== "function") {
      recoveryFolderInput.click();
      return;
    }
    try {
      const directory = await window.showDirectoryPicker({mode: "read"});
      stageAssetSelection(folderSelection(directory));
    } catch (error) {
      if (error.name === "AbortError") return;
      importResult.hidden = false;
      importResult.textContent = userError("ASSET_IMPORT_FOLDER_OPEN_FAILED",
        "フォルダーを開けませんでした。ファイルかZIPを追加することもできます。", error);
    }
  }

  recoveryFilePicker.addEventListener("click", () => recoveryFiles.click());
  recoveryFiles.addEventListener("change", () => {
    const file = recoveryFiles.files[0];
    if (file) stageAssetSelection({name: file.name, scan: () => selectedFiles([file])});
    recoveryFiles.value = "";
  });
  recoveryFolder.addEventListener("click", () => void selectRecoveryFolder());
  recoveryFolderInput.addEventListener("change", () => {
    const files = [...recoveryFolderInput.files];
    if (files.length) stageAssetSelection({
      name: files[0].webkitRelativePath.split("/")[0],
      kind: "folder",
      scan: () => selectedFiles(files),
    });
    recoveryFolderInput.value = "";
  });
  recoveryZip.addEventListener("click", () => recoveryZipInput.click());
  recoveryZipInput.addEventListener("change", () => {
    const archive = recoveryZipInput.files[0];
    if (archive) stageAssetSelection(zipSelection(archive));
    recoveryZipInput.value = "";
  });
}
