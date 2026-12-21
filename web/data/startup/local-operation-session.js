import {boundary, fail, ok} from "../../shared/io.js";
import {LOCAL_OPERATION_SESSION_CHANNEL, bindLocalOperationSession, completeLocalOperationHandoff,
  hasBoundOperationSession, localOperationSession, localOperationSessionEvents, requireOperationSessionForClient,
  verifyLocalOperationSession, withOperationSessionRecovery, resetInvalidLocalOperationSession} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";

export function installLocalOperationSession(dialog, onLost) {
  const description = dialog.querySelector("p");
  const accept = dialog.querySelector("[data-operation-session-accept]");
  const cancel = dialog.querySelector("[data-operation-session-cancel]");
  let lost = false;
  let expiryTimer;
  let checking = null;
  let channel;

  const showLost = () => {
    if (lost) return;
    lost = true;
    clearTimeout(expiryTimer);
    onLost();
    description.textContent = "操作権が失効しました。未確定の選択や編集を取り消しました。保存済みの進行を確認するにはページを再読み込みしてください。";
    accept.textContent = "ページを再読み込み";
    accept.onclick = () => location.reload();
    cancel.hidden = true;
    dialog.oncancel = event => event.preventDefault();
    if (!dialog.open) dialog.showModal();
  };

  const check = () => {
    if (lost || !hasBoundOperationSession()) return;
    checking ??= boundary(() => verifyLocalOperationSession()).then(result => {
      if (!result.ok) showLost();
    }).finally(() => { checking = null; });
    return checking;
  };
  const observed = event => {
    clearTimeout(expiryTimer);
    if (!lost) expiryTimer = setTimeout(check, Math.max(0, event.detail - Date.now()));
  };
  localOperationSessionEvents.addEventListener("observed", observed);
  localOperationSessionEvents.addEventListener("lost", showLost);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void check(); });
  window.addEventListener("pageshow", () => void check());
  window.addEventListener("focus", () => void check());

  const listen = () => {
    if (channel || typeof BroadcastChannel !== "function") return;
    channel = new BroadcastChannel(LOCAL_OPERATION_SESSION_CHANNEL);
    channel.onmessage = () => void check();
  };

  function confirm(signal, invalid = false) {
    description.textContent = invalid
      ? "操作セッションの保存形式が現行仕様と一致しません。以前の操作権と未保存の編集を失効させ、操作権を再作成します。保存済みの進行と素材は保持します。"
      : "前回の操作権が残っています。ページを再読み込みした場合にも表示されます。この画面で続ける場合は「ここで続ける」を選んでください。別のタブやウィンドウで操作中の場合、その画面の操作権と未保存の編集は失効します。保存済みの進行は保持されます。";
    accept.textContent = invalid ? "操作権を再作成" : "ここで続ける";
    cancel.hidden = false;
    return new Promise(resolve => {
      const finish = confirmed => {
        signal.removeEventListener("abort", aborted);
        accept.onclick = cancel.onclick = dialog.oncancel = null;
        dialog.close();
        resolve(confirmed);
      };
      const aborted = () => finish(false);
      accept.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      dialog.oncancel = event => { event.preventDefault(); finish(false); };
      signal.addEventListener("abort", aborted, {once:true});
      if (signal.aborted) aborted();
      else dialog.showModal();
    });
  }

  return {
    async acquire(signal, recover) {
      requireOperationSessionForClient();
      if (lost) return fail("操作権を再取得するにはページを再読み込みしてください。");
      const read = await boundary(() => localOperationSession("read"));
      if (!read.ok) {
        if (read.exception?.logContext?.diagnostic !== "invalid_operation_session" || hasBoundOperationSession())
          return read;
        const invalid = await localOperationSession("readInvalid");
        if (!await confirm(signal, true)) return fail("操作権の再作成を取り消しました。");
        signal.throwIfAborted();
        const restored = await withOperationSessionRecovery(recover);
        if (!restored.ok) return restored;
        signal.throwIfAborted();
        const acquired = await resetInvalidLocalOperationSession(invalid, async () => {
          await requireSettledAssetOperations(null, {rejectPreparingBuild:true});
          return true;
        });
        await bindLocalOperationSession(acquired.session_generation);
        listen();
        return ok(restored.value);
      }
      const record = read.value;
      if (record.phase === "idle") {
        const acquired = await localOperationSession("acquireIdle");
        await bindLocalOperationSession(acquired.session_generation);
        listen();
        return ok(null);
      }
      const own = await boundary(() => localOperationSession("check", record.session_generation));
      if (own.ok) {
        await bindLocalOperationSession(record.session_generation);
        listen();
        return ok(null);
      }
      if (hasBoundOperationSession()) { showLost(); return fail("操作権が失効しました。"); }
      if (!await confirm(signal)) return fail("操作権の引継ぎを取り消しました。");
      signal.throwIfAborted();
      const draining = record.phase === "draining" ? record : await localOperationSession("beginHandoff", record);
      const restored = await withOperationSessionRecovery(recover);
      if (!restored.ok) return restored;
      signal.throwIfAborted();
      const acquired = await completeLocalOperationHandoff(draining, async () => {
        await requireSettledAssetOperations(null, {rejectPreparingBuild:true});
        return true;
      });
      await bindLocalOperationSession(acquired.session_generation);
      listen();
      return ok(restored.value);
    },
  };
}
