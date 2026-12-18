import {inventorySyncError, receiptReadError} from "./economy-errors.js";

export function showOfflineDraw(panel, economy, renderCharacters, allowOpen) {
  const receipt = economy.ok ? economy.value.latestDraw : null;
  const syncFailure = economy.ok && !economy.value.inventory.ok ? economy.value.inventory : null;
  const lookupFailure = economy.ok ? economy.value.lookupFailure : null;
  const status = panel.querySelector("#offline-draw-status");
  const awardsList = panel.querySelector("#offline-draw-awards");
  const retry = panel.querySelector("#offline-inventory-retry");
  const history = panel.querySelector("#offline-draw-history");
  const lookup = panel.querySelector("#offline-draw-lookup");
  const missing = lookupFailure?.kind === "receipt_missing";
  const ids = economy.ok ? economy.value.receiptIds ?? [] : [];
  history.replaceChildren(...ids.map(id => {
    const option = document.createElement("option");
    option.value = String(id);
    option.textContent = String(id);
    return option;
  }));
  const selectedId = receipt?.gacha_operation_id ?? economy.value?.lookupId;
  if (ids.includes(selectedId)) history.value = String(selectedId);
  history.disabled = lookup.disabled = !ids.length;
  lookup.textContent = "結果を照会";
  retry.hidden = !syncFailure && (!lookupFailure || missing);
  retry.textContent = syncFailure ? "所持データの同期を再試行" : "結果の照会を再試行";
  if (lookupFailure) {
    status.textContent = missing ? lookupFailure.error
      : receiptReadError(lookupFailure, "確定済みのガチャ結果を読み込めませんでした。");
    renderCharacters(awardsList, []);
    if (allowOpen) panel.open = true;
    return;
  }
  if (syncFailure) {
    status.textContent = inventorySyncError(syncFailure, "ガチャの結果を所持データに反映できませんでした。");
    renderCharacters(awardsList, []);
    if (allowOpen) panel.open = true;
    return;
  }
  if (!receipt) {
    renderCharacters(awardsList, []);
    status.textContent = economy.ok ? "確定済みの結果はありません。"
      : receiptReadError(economy, "結果を読み込めませんでした。");
    return;
  }
  const recovered = economy.value.recoveredDraw !== null;
  status.textContent = recovered
    ? `操作 ${receipt.gacha_operation_id} の確定結果を復元しました。`
    : `操作 ${receipt.gacha_operation_id}`;
  renderCharacters(awardsList, receipt.awarded);
  if (recovered && allowOpen) panel.open = true;
}
