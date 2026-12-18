import {renderImportPage} from "./asset-import-results.js";

export function disableImportControls(controls) {
  const wasDisabled = controls.map(control => control.disabled);
  for (const control of controls) control.disabled = true;
  return () => controls.forEach((control, index) => { control.disabled = wasDisabled[index]; });
}

export function createAssetImportScreen({
  recovery, assetRecoveryControls, assetRecoveryHelp, recoveryFiles, recoveryFilePicker, pendingList,
  recoveryZip, recoveryZipInput, recoveryFolder, recoveryFolderInput, recoveryDescription, recoveryRetryActions,
  assetImportBack, importSource, importStartActions, importMove,
}) {
  let page = 0;
  let results = [];
  let visibleResults = results;
  const filter = document.querySelector("#recovery-import-filter");
  const render = index => { page = renderImportPage(visibleResults, index); };
  return {
    installActions({importRecoveryFiles, stageAssetSelection, cancelAssetImport, importCancel}) {
      document.querySelector("#recovery-import-start").addEventListener("click", () => void importRecoveryFiles());
      document.querySelector("#recovery-import-stage").addEventListener("click", () => void importRecoveryFiles(false, null, true));
      importMove.addEventListener("click", () => {
        if (window.confirm("ゲーム内へファイルの移動はゲーム終了時に消える可能性がある。移動を開始しますか？"))
          void importRecoveryFiles(true);
      });
      document.querySelector("#recovery-import-selection-cancel").addEventListener("click", () => stageAssetSelection(null));
      filter.addEventListener("change", () => {
        visibleResults = filter.value ? results.filter(result => result.kind === filter.value) : results;
        render(0);
      });
      document.querySelector("#recovery-import-prev").addEventListener("click", () => render(page - 1));
      document.querySelector("#recovery-import-next").addEventListener("click", () => render(page + 1));
      importCancel.addEventListener("click", cancelAssetImport);
    },
    showResults(entries, details) {
      filter.value = "";
      results = visibleResults = entries;
      details.hidden = entries.length === 0;
      render(0);
    },
    show(fromTitle, canImport) {
      assetRecoveryControls.hidden = assetRecoveryHelp.hidden = !canImport;
      recoveryFiles.disabled = recoveryFilePicker.disabled = pendingList.disabled = !canImport;
      recoveryZip.disabled = recoveryZipInput.disabled = !canImport;
      const canSelectFolder = typeof window.showDirectoryPicker === "function" || "webkitdirectory" in recoveryFolderInput;
      recoveryFolder.hidden = !canImport;
      recoveryFolder.disabled = recoveryFolderInput.disabled = !canImport || !canSelectFolder;
      document.querySelector("#recovery-folder-unavailable").hidden = !canImport || canSelectFolder;
      recoveryDescription.hidden = recoveryRetryActions.hidden = fromTitle;
      assetImportBack.hidden = !fromTitle;
      recovery.hidden = false;
    },
    showSelection(choice) {
      importSource.hidden = importStartActions.hidden = choice === null;
      importSource.textContent = choice ? `選択：${choice.name}` : "";
      importMove.hidden = !choice?.requestMove;
    },
  };
}
