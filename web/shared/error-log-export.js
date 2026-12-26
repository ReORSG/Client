const mime = "text/plain;charset=utf-8";
const fileName = "error.log";
const exportErrors = {
  NotAllowedError:"ブラウザーがログの読み取りまたは保存操作を許可しませんでした。",
  SecurityError:"この起動環境ではログの保存先にアクセスできません。",
  NotSupportedError:"このブラウザーではログを安全に読み取るための排他機能を利用できません。",
  NotFoundError:"確定済みのエラーログがありません。",
  QuotaExceededError:"端末の保存容量が不足しています。",
};

function exportError(exception) {
  return Object.hasOwn(exportErrors, exception?.name) ? exportErrors[exception.name]
    : "確定済みのエラーログを取得できませんでした。";
}

export function installErrorLogExport(button, {
  snapshot, clear, onError, share = globalThis.navigator, urls = URL, page = globalThis,
}) {
  const container = button.parentElement;
  const result = container.querySelector("[data-error-log-result]");
  const clearButton = container.querySelector("[data-error-log-clear]");
  const save = container.querySelector("[data-error-log-save]");
  const shareButton = container.querySelector("[data-error-log-share]");
  let url;
  let payload;
  let snapshotNotice = "";
  let pageGeneration = 0;

  function clearPrepared() {
    save.hidden = shareButton.hidden = true;
    save.removeAttribute("href");
    if (url) urls.revokeObjectURL(url);
    url = undefined;
    payload = undefined;
    snapshotNotice = "";
  }

  page.addEventListener("pagehide", () => {
    pageGeneration++;
    clearPrepared();
    result.textContent = "";
    shareButton.disabled = button.disabled = false;
  });
  button.addEventListener("click", async () => {
    const generation = pageGeneration;
    clearPrepared();
    button.disabled = true;
    result.textContent = "確定済みのエラーログを準備しています。";
    try {
      const prepared = await snapshot();
      if (generation !== pageGeneration) return;
      if (prepared.tooLarge) {
        result.textContent = "エラーログが大きいため、一貫したコピーを取得できませんでした。";
        return;
      }
      url = urls.createObjectURL(prepared.blob);
      save.href = url;
      save.download = fileName;
      save.hidden = false;
      if (typeof File === "function" && typeof share?.share === "function" && typeof share.canShare === "function") {
        const candidate = {files:[new File([prepared.blob], fileName, {type:mime})]};
        try {
          if (share.canShare(candidate)) {
            payload = candidate;
            shareButton.hidden = false;
          }
        } catch { /* This context cannot share files. The download link remains available. */ }
      }
      snapshotNotice = prepared.incomplete ? " ログに不完全な行が含まれています。" : "";
      result.textContent = (payload ? "ログを準備しました。「端末に保存・共有」から保存先を選んでください。"
        : "ログを準備しました。「error.log を保存」を押してください。") + snapshotNotice;
    } catch (exception) {
      if (generation !== pageGeneration) return;
      clearPrepared();
      result.textContent = exportError(exception);
      onError(exception);
    } finally {
      if (generation === pageGeneration) button.disabled = false;
    }
  });
  clearButton?.addEventListener("click", async () => {
    if (button.disabled || !page.confirm("保存済みのエラーログを削除しますか？")) return;
    const generation = ++pageGeneration;
    clearPrepared();
    clearButton.disabled = button.disabled = true;
    try {
      await clear();
      if (generation === pageGeneration) result.textContent = "エラーログを削除しました。";
    } catch {
      if (generation === pageGeneration) result.textContent = "エラーログを削除できませんでした。";
    } finally {
      clearButton.disabled = false;
      if (generation === pageGeneration) button.disabled = false;
    }
  });
  if (clearButton && clear) clearButton.hidden = false;
  save.addEventListener("click", () => {
    result.textContent = "error.log の保存を要求しました。" + snapshotNotice;
  });
  shareButton.addEventListener("click", async () => {
    if (!payload) return;
    const generation = pageGeneration;
    shareButton.disabled = button.disabled = true;
    try {
      // Invoke sharing directly from this gesture, without awaiting OPFS or another task first.
      await share.share(payload);
      if (generation !== pageGeneration) return;
      result.textContent = "端末の共有画面へ error.log を渡しました。" + snapshotNotice;
    } catch (exception) {
      if (generation !== pageGeneration) return;
      if (exception.name === "AbortError") {
        result.textContent = "共有をキャンセルしました。「error.log を保存」も利用できます。" + snapshotNotice;
      } else {
        result.textContent = "端末の共有機能で保存できませんでした。「error.log を保存」をお試しください。" + snapshotNotice;
        onError(exception);
      }
    } finally {
      if (generation === pageGeneration) shareButton.disabled = button.disabled = false;
    }
  });
}
