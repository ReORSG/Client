import {boundary} from "../shared/io.js";
import {generation} from "../storage/offline-store.js";

export function requestInitialOwnership(gameAssets, current, onCommitted, prepareEvidence) {
  const open = document.querySelector("#open-initial-ownership");
  const dialog = document.querySelector("#initial-ownership");
  const form = dialog.querySelector("form");
  const status = dialog.querySelector("[role=status]");
  const cancel = dialog.querySelector("[data-cancel]");
  const submit = form.querySelector("[type=submit]");
  const fieldset = form.querySelector("fieldset");
  const handlers = new AbortController();
  const {signal} = handlers;
  const show = () => { if (current() && !dialog.open) dialog.showModal(); };
  const setSaving = saving => { fieldset.disabled = cancel.disabled = submit.disabled = saving; };
  open.addEventListener("click", show, {signal});
  cancel.addEventListener("click", () => dialog.close(), {signal});
  dialog.addEventListener("cancel", event => { if (submit.disabled) event.preventDefault(); }, {signal});
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!current() || submit.disabled) return;
    const mode = new FormData(form).get("mode");
    if (typeof mode !== "string") return;
    setSaving(true);
    status.textContent = "初回配布を準備しています…";
    const attempt = await boundary(async () => {
      if (prepareEvidence) {
        const prepared = await prepareEvidence(signal);
        if (!prepared.ok) return prepared;
      }
      const epoch = await generation();
      return gameAssets.commitInitialOwnership(mode, epoch, () => current() && dialog.open && !signal.aborted);
    });
    if (signal.aborted) return;
    setSaving(false);
    const saved = attempt.ok ? attempt.value : attempt;
    if (!saved.ok) {
      const recoveryHint = saved.initialResourcesInvalidated
        ? "「後で選ぶ」で閉じ、設定からタイトルに戻って初回準備を再試行してください。"
        : "";
      status.textContent = [saved.error, saved.path ?? saved.logContext?.path, recoveryHint].filter(Boolean).join("\n");
      return;
    }
    open.hidden = true;
    dialog.close();
    onCommitted();
  }, {signal});
  form.reset();
  setSaving(false);
  status.textContent = "";
  open.hidden = false;
  show();
  return () => {
    handlers.abort();
    open.hidden = true;
    if (dialog.open) dialog.close();
  };
}
