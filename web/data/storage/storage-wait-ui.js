import {ASSET_STORAGE_WRITE_LOCKS, QUEST_PARTY_LOCK, QUEST_RUN_LOCK, withLocks} from "./offline-store.js";

const recoveryLocks = ["reorsg-bootstrap-install", "reorsg-client-build-check", QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK,
  ...ASSET_STORAGE_WRITE_LOCKS];

export function isStorageWaitFailure(failure) {
  return failure?.code === "STORAGE_BUSY" || failure?.startupCode === "STORAGE_BUSY" ||
    failure?.exception?.supportCode === "STORAGE_BUSY" || failure?.reason === "writer_stop_unconfirmed" ||
    failure?.exception?.reason === "writer_stop_unconfirmed" ||
    (failure?.startupCode === "TITLE_PREPARE_TIMEOUT" &&
      ["wait_retired_scene_cleanup", "wait_dictionary_update_stop", "wait_distribution_storage", "prepare_startup_build", "prepare_local_recovery",
        "prepare_startup_dictionaries", "prepare_title_dictionaries"]
        .includes(failure.logContext?.stage));
}

async function waitForPreviousWork(work, signal) {
  if (!work) return;
  let cancel;
  try {
    await Promise.race([work, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, {once:true});
      if (signal.aborted) cancel();
    })]);
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

export function installStorageWaitUI({button, cancel, status, beforeWait, previousWork, onWaiting, readyMessage,
  startup = false}) {
  let failure;
  let request;
  const reset = () => {
    const wasWaiting = !!request;
    request?.abort();
    request = undefined;
    failure = undefined;
    button.hidden = cancel.hidden = status.hidden = true;
    button.disabled = false;
    if (wasWaiting) onWaiting?.(false);
  };
  const offer = result => {
    reset();
    if (!isStorageWaitFailure(result)) return;
    failure = result;
    button.hidden = false;
    status.textContent = "別のタブで処理中の場合は、処理の完了を待つか、不要なタブを閉じてください。";
    status.hidden = false;
  };
  button.addEventListener("click", async () => {
    if (request || !failure) return;
    const observed = failure;
    const controller = new AbortController();
    const {signal} = controller;
    request = controller;
    button.disabled = true;
    cancel.hidden = false;
    onWaiting?.(true);
    status.textContent = "保存処理の終了を待っています…";
    try {
      // A cancelled wait never releases an active Writer's lock or cancels its I/O.
      await waitForPreviousWork(beforeWait?.(), signal);
      signal.throwIfAborted();
      const previous = previousWork?.();
      if (previous) {
        status.textContent = "前の起動処理が停止するまで待っています…";
        await waitForPreviousWork(previous, signal);
      }
      signal.throwIfAborted();
      status.textContent = "保存領域のロック解放を待っています…";
      const name = observed.logContext?.storage_lock ?? observed.exception?.storageLock;
      const names = recoveryLocks.includes(name) ? [name] : startup ? recoveryLocks : ASSET_STORAGE_WRITE_LOCKS;
      // Probe one lock at a time, releasing each immediately so unrelated writers can finish.
      for (const lock of names) {
        signal.throwIfAborted();
        await withLocks([lock], () => {}, {wait:true, signal});
      }
      signal.throwIfAborted();
      if (request !== controller) return;
      status.textContent = readyMessage;
      failure = undefined;
      button.hidden = true;
    } catch {
      if (request !== controller) return;
      status.textContent = signal.aborted ? "待機を中止しました。保存処理の終了を待ち直せます。"
        : "保存領域の確認を完了できませんでした。別のタブの処理を確認し、もう一度お試しください。";
    } finally {
      if (request === controller) {
        request = undefined;
        cancel.hidden = true;
        button.disabled = false;
        onWaiting?.(false);
      }
    }
  });
  cancel.addEventListener("click", () => request?.abort());
  reset();
  return {offer, reset, get waiting() { return !!request; }};
}
