import {boundary, fail, ok} from "../shared/io.js";
import {explainChangedDrawQuote, inventorySyncError} from "./economy-errors.js";
import {showOfflineDraw} from "./draw-receipt-panel.js";
import {characterLists} from "./character-lists.js";
import {installUnitListOptions} from "./unit-list-options.js";
import {installUnitSaleLocks} from "./unit-sale-locks.js";
import {prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt} from "./offline-economy.js";

export function installOfflineEconomyUI(runtime, {current, showError, repairGameData,
  selectOwned = null, readOwnedCard = null, readOwnedList = null, renderOwnedIcons = null,
  prepareInventoryRead = null,
  readDrawReceipt = readOfflineDrawReceipt, readDrawHistory = readOfflineDrawHistory}) {
  const controls = document.querySelector("#offline-gacha-controls");
  const balanceStatus = controls.querySelector("[data-gacha-balances]");
  const drawProgress = controls.querySelector("[data-gacha-draw-progress]");
  const fixedOptions = controls.querySelector("[data-gacha-fixed-options]");
  const bindingStatus = controls.querySelector("[data-gacha-binding-status]");
  const repair = controls.querySelector("[data-gacha-data-repair]");
  const repairStatus = controls.querySelector("[data-gacha-data-status]");
  const drawResult = document.querySelector("#offline-draw-result");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  const history = drawResult.querySelector("#offline-draw-history");
  const lookup = drawResult.querySelector("#offline-draw-lookup");
  const inventory = document.querySelector("#offline-gacha-inventory");
  const owned = inventory.querySelector("ol");
  const inventoryStatus = inventory.querySelector("[role=status]");
  const inventoryReadRetry = inventory.querySelector("#offline-unit-inventory-retry");
  const enhancementStatus = document.querySelector("#offline-unit-enhancement-status");
  const characters = characterLists(() => runtime.gameAssets, showError, current, renderOwnedIcons);
  const displayedDraws = new Map();
  const saleLocks = installUnitSaleLocks(inventory.querySelector("#offline-unit-sale-locks"), {
    readOwnedList,
    readNames:() => runtime.gameAssets.characterChoices(),
    current:() => current() && scene === "user/unit/list",
    sell:(...args) => runtime.gameAssets.ownedSale(...args),
    refresh:repair => refreshOfflineEconomy(null, !repair),
  });
  const listOptions = readOwnedList ? installUnitListOptions(document.getElementById("offline-unit-order"), async (options, stillCurrent) => {
    const visit = sceneVisit;
    if (scene !== "user/unit/list" || !runtime.offlineEconomy?.value?.owned) return false;
    const attempted = await boundary(() => readOwnedList(options));
    const result = attempted.ok ? attempted.value : attempted;
    if (!current() || sceneVisit !== visit || !stillCurrent()) return false;
    if (!result.ok) {
      inventoryStatus.textContent = result.error;
      return false;
    }
    characters.render(owned, result.value, selectOwned, readOwnedCard);
    inventoryStatus.textContent = `表示 ${result.value.length} 件`;
    return true;
  }) : null;
  const renderReceipt = (list, records) => characters.render(list, records);
  drawResult.hidden = true;
  drawResult.open = false;
  inventoryRetry.disabled = false;
  let scene = null;
  let listScroll = 0;
  let sceneVisit = 0;
  let drawing = false;
  let repairing = false;
  let repairMode = null;
  let economyRefresh = null;
  let pendingDrawReceipt = null;
  let readingDrawReceipt = null;
  let displayedDrawResult = false;
  const operationInProgress = () => drawing || repairing || economyRefresh !== null;
  const needsInventoryRecovery = economy => economy?.ok && economy.value?.inventory?.ok === false;
  const browsing = () => drawResult.open;
  const renderMode = () => { controls.hidden = scene !== "gacha/gacha_top" || browsing(); };
  function showDrawProgress(message) {
    drawProgress.hidden = !message;
    drawProgress.textContent = message;
  }
  function renderControls(economy) {
    displayedDraws.clear();
    const snapshot = economy.ok ? economy.value : null;
    const ownedSlots = snapshot?.owned?.filter(record => record.owned_instance_id > 0).length;
    const free = ownedSlots === undefined ? null : snapshot.owned.length - ownedSlots;
    balanceStatus.textContent = snapshot?.balances && free !== null
      ? `聖王石 ${snapshot.balances["1"]}・騎士ポイント ${snapshot.balances["3"]}・所持 ${ownedSlots} / ${snapshot.owned.length}・空き ${free}`
      : "残高・所持データを確認できません。";
    const busy = operationInProgress();
    const issues = new Set();
    const summaries = [];
    const buttons = runtime.gameAssets?.gachaButtonNames() ?? [];
    const bound = new Set(buttons.filter(name => runtime.hasSceneAction?.("gacha/gacha_top", name)));
    for (const name of buttons) {
      const input = runtime.gameAssets?.gachaButtonDraw(name, snapshot?.balances?.[3] ?? 0);
      if (!input?.ok) continue;
      const {kind, id, draws, item_id, cost} = input.value;
      const ready = runtime.gameAssets.gachaReady(kind, id);
      if (!ready.ok) issues.add(ready.kind);
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      const reason = needsInventoryRecovery(economy) ? "所持データの同期が必要"
        : !ready.ok ? ready.error ?? "抽選データを利用できません"
        : free === null || !snapshot?.balances ? "所持・残高未確認"
        : draws === 0 || snapshot.balances[item_id] < cost ? "残高不足" : free < draws ? "空き枠不足" : "";
      const description = `${currency}で${draws}連（${cost}）${reason ? "・" + reason : ""}`;
      if (bound.has(name)) {
        displayedDraws.set(name, input.value);
        if (runtime.active?.scene === "gacha/gacha_top")
          runtime.setButtonEnabled?.(runtime.active, `ui.button.${name}`, !busy && !browsing() && !reason && draws > 0);
        const summary = document.createElement("li");
        summary.textContent = description;
        summaries.push(summary);
      }
    }
    fixedOptions.replaceChildren(...summaries);
    fixedOptions.hidden = summaries.length === 0;
    bindingStatus.hidden = bound.size === buttons.length;
    bindingStatus.textContent = bound.size === 0 ? "この配布では抽選ボタンを利用できません。"
      : bound.size < buttons.length ? "この配布では一部の抽選ボタンを利用できません。" : "";
    repairMode = ["missing", "corrupt", "unavailable"].some(kind => issues.has(kind)) ? "download"
      : issues.has("invalid_published_data") ? "revision" : null;
    repair.hidden = !repairMode;
    repair.disabled = busy;
    repair.textContent = repairMode === "revision" ? "抽選データの修正版を確認" : "抽選データを再取得";
  }
  function renderEconomy(economy, openReceipt = false, keepReceiptClosed = false) {
    renderControls(economy);
    const wasOpen = drawResult.open;
    showOfflineDraw(drawResult, economy, renderReceipt, !keepReceiptClosed);
    if (openReceipt && !keepReceiptClosed) drawResult.open = true;
    if (!wasOpen && drawResult.open) displayedDrawResult = true;
    renderMode();
  }
  function renderInventory(economy) {
    const snapshot = economy.ok ? economy.value.owned : null;
    const records = snapshot?.filter(record => record.owned_instance_id > 0) ?? [];
    inventoryReadRetry.hidden = Boolean(snapshot);
    inventoryStatus.textContent = snapshot
      ? records.length ? `所持 ${records.length} / ${snapshot.length}` : "所持キャラクターはいません。"
      : economy.ok && !economy.value.inventory.ok
        ? inventorySyncError(economy.value.inventory, "所持データを同期できませんでした。同期を再試行してください。")
        : "確定済みの所持データを確認できません。";
    characters.render(owned, records, selectOwned, readOwnedCard);
  }
  const refreshOfflineEconomy = (operationId = null, viewOnly = false) => {
    const visit = sceneVisit;
    const source = runtime.gameAssets;
    const valid = () => current() && sceneVisit === visit && runtime.gameAssets === source;
    if (operationId === null && pendingDrawReceipt === null && !economyRefresh && scene === "gacha/gacha_top" && drawResult.open)
      operationId = runtime.offlineEconomy?.value?.latestDraw?.gacha_operation_id ?? null;
    if (operationId !== null) {
      if (economyRefresh && readingDrawReceipt === operationId && pendingDrawReceipt === operationId)
        return economyRefresh;
      pendingDrawReceipt = operationId;
      if (economyRefresh) return economyRefresh.then(() => !valid() || pendingDrawReceipt === null
        ? undefined : refreshOfflineEconomy(null, viewOnly));
    }
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    if (scene === "user/unit/list") {
      inventoryReadRetry.disabled = true;
      inventoryStatus.textContent = "確定済みの所持データを確認しています。";
    }
    lookup.disabled = true;
    repair.disabled = true;
    const receiptId = readingDrawReceipt = pendingDrawReceipt;
    const resultWasOpen = drawResult.open;
    economyRefresh = (async () => {
      const economy = receiptId === null ? await boundary(async () => {
        await prepareInventoryRead?.();
        return (viewOnly ? readDrawHistory : prepareOfflineEconomy)();
      })
        : await (async () => {
          const attempt = await boundary(() => readDrawReceipt(receiptId, {includeSnapshot:true}));
          if (!valid() || pendingDrawReceipt !== receiptId) return null;
          const receipt = attempt.ok ? attempt.value : attempt;
          if (receipt.ok || receipt.kind === "receipt_missing")
            pendingDrawReceipt = null;
          if (receipt.ok) {
            const {receipt: selected, repaired, ...snapshot} = receipt.value;
            return ok({...snapshot, latestDraw:selected, recoveredDraw:repaired ? selected : null, inventory:ok(null)});
          }
          if (receipt.kind === "receipt_missing") {
            return ok({...receipt.snapshot, latestDraw:null, recoveredDraw:null,
              inventory:receipt.snapshot?.inventory ?? ok(null), lookupFailure:receipt, lookupId:receiptId});
          }
          return ok({receiptIds:runtime.offlineEconomy?.value?.receiptIds ?? [],
            balances:null, owned:null,
            latestDraw:null, recoveredDraw:null,
            inventory:receipt.kind === "recovery_required" ? receipt : ok(null),
            lookupFailure:receipt.kind !== "recovery_required" ? receipt : null, lookupId:receiptId});
        })();
      if (!valid() || economy === null || (receiptId === null && pendingDrawReceipt !== null)) return;
      if (economy.ok && economy.value === null) {
        runtime.offlineEconomy = ok({latestDraw:null, recoveredDraw:null, inventory:ok(null), receiptIds:[]});
        if (scene === "gacha/gacha_top") renderEconomy(runtime.offlineEconomy);
        if (scene === "user/unit/list") renderInventory(runtime.offlineEconomy);
        return;
      }
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      if (scene === "gacha/gacha_top") renderEconomy(economy, receiptId !== null, resultWasOpen && !drawResult.open);
      if (scene === "user/unit/list") renderInventory(economy);
    })().finally(() => {
      economyRefresh = null;
      readingDrawReceipt = null;
      if (current()) inventoryRetry.disabled = false;
      if (valid() && scene === "user/unit/list") inventoryReadRetry.disabled = false;
      if (scene === "gacha/gacha_top" && current() && runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
    });
    return economyRefresh;
  };
  lookup.onclick = () => {
    if (scene !== "gacha/gacha_top" || !current() || lookup.disabled || operationInProgress()) return;
    const id = Number(history.value);
    if (Number.isSafeInteger(id) && id > 0) return refreshOfflineEconomy(id);
  };
  drawResult.ontoggle = () => {
    const displayed = displayedDrawResult;
    displayedDrawResult = false;
    if (!displayed && drawResult.open && (drawing || repairing)) drawResult.open = false;
    renderMode();
    if (displayed) return;
    if (scene === "gacha/gacha_top" && current() && drawResult.open && !economyRefresh)
      return refreshOfflineEconomy(null, true);
  };
  inventoryReadRetry.onclick = () => {
    if (scene === "user/unit/list" && current()) return refreshOfflineEconomy(null, true);
  };
  inventoryRetry.onclick = async () => {
    if (scene !== "gacha/gacha_top" || !current()) return;
    const refreshed = await boundary(() => refreshOfflineEconomy(null, true));
    if (!refreshed.ok && current()) {
      showError(refreshed.error, "所持データの確認を完了できませんでした。", "INVENTORY_REFRESH_FAILED");
    }
  };
  const ui = {
    refreshOfflineEconomy,
    canLeave() {
      return (scene === "gacha/gacha_top" || scene === "user/unit/list") && operationInProgress()
        ? fail("所持データまたはガチャの処理が終わるまでお待ちください。") : ok(null);
    },
    async drawFromScene(name) {
      const active = runtime.active;
      const assets = runtime.gameAssets;
      const stillDisplayed = () => current() && active?.scene === "gacha/gacha_top" && runtime.active === active && runtime.gameAssets === assets;
      if (!stillDisplayed() || operationInProgress() || browsing()) return fail("ガチャを実行できません。");
      if (needsInventoryRecovery(runtime.offlineEconomy)) {
        renderEconomy(runtime.offlineEconomy, true);
        const message = "所持データの同期を再試行してから抽選してください。";
        return {...fail(message), code:"GACHA_INVENTORY_SYNC_REQUIRED", userMessage:message};
      }
      const drawRequest = displayedDraws.get(name);
      if (!drawRequest || !drawRequest.draws) return fail("現在は抽選できません。");
      const {kind, id, draws} = drawRequest;
      drawing = true;
      showDrawProgress("抽選条件を確認しています。");
      if (runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
      try {
        const quoted = await assets.quoteDraw(kind, id, draws);
        if (!stillDisplayed()) return fail("画面が変更されました。");
        if (!quoted.ok) {
          if (quoted.code === "GACHA_QUOTE_CHANGED") await refreshOfflineEconomy(null, true);
          return explainChangedDrawQuote(quoted);
        }
        const {cost, balance, free_slots} = quoted.value.capacity;
        const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
        if (!window.confirm(`${draws}連ガチャ\n消費：${currency} ${cost}\n現在の残高：${balance}\n所持枠の空き：${free_slots}`)) return ok(null);
        if (!stillDisplayed()) return fail("画面が変更されました。");
        showDrawProgress("抽選結果を保存しています。");
        const result = await assets.saveDraw(kind, id, draws, quoted.value, stillDisplayed);
        if (!stillDisplayed()) return result;
        const operationId = result.ok ? result.value.gacha_operation_id
          : result.kind === "recovery_required" ? result.operationId ?? null : null;
        showDrawProgress("確定結果と所持データを確認しています。");
        await refreshOfflineEconomy(operationId, true);
        return explainChangedDrawQuote(result);
      } finally {
        drawing = false;
        if (stillDisplayed()) {
          showDrawProgress("");
          if (runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
        }
      }
    },
    setScene(name) {
      const visit = ++sceneVisit;
      saleLocks?.reset();
      const returningToList = scene === "unit_detail" && name === "user/unit/list";
      if (scene === "user/unit/list" && name === "unit_detail") listScroll = owned.scrollTop;
      else if (!returningToList) {
        listScroll = 0;
        listOptions?.reset();
      }
      pendingDrawReceipt = null;
      displayedDraws.clear();
      scene = name;
      repairStatus.textContent = "";
      showDrawProgress("");
      drawResult.hidden = scene !== "gacha/gacha_top";
      drawResult.open = false;
      displayedDrawResult = false;
      inventory.hidden = scene !== "user/unit/list";
      enhancementStatus.hidden = scene !== "unit_enhance";
      inventoryReadRetry.hidden = true;
      renderMode();
      characters.clear(owned);
      characters.reset();
      if (scene === "gacha/gacha_top") {
        renderEconomy(ok({inventory:ok(null), latestDraw:null}));
        drawResult.querySelector("#offline-draw-status").textContent = "確定済みの結果を確認しています。";
      }
      if (scene === "user/unit/list") {
        inventoryStatus.textContent = "確定済みの所持データを確認しています。";
      }
      if (scene === "gacha/gacha_top" || scene === "user/unit/list") {
        queueMicrotask(async () => {
          if (economyRefresh) await economyRefresh;
          if (sceneVisit === visit && current() && runtime.active?.scene === name) {
            await refreshOfflineEconomy(null, true);
            if (returningToList && sceneVisit === visit && current()) {
              await listOptions?.refresh();
              if (sceneVisit === visit && current()) owned.scrollTop = listScroll;
            }
          }
        });
      }
    },
    dispose() {
      sceneVisit++;
      pendingDrawReceipt = null;
      scene = null;
      saleLocks?.reset();
      inventoryRetry.onclick = lookup.onclick = drawResult.ontoggle = inventoryReadRetry.onclick = null;
      repair.onclick = null;
      characters.clear(owned);
      characters.reset();
    },
  };
  repair.onclick = async () => {
    if (scene !== "gacha/gacha_top" || !current() || repair.disabled || !repairMode) return;
    const active = runtime.active;
    const download = repairMode === "download";
    repairing = true;
    repairStatus.textContent = download ? "抽選データを確認・取得しています。" : "公開中の修正版を確認しています。";
    renderControls(runtime.offlineEconomy ?? ok(null));
    try {
      const attempt = await boundary(() => repairGameData(download));
      const result = attempt.ok ? attempt.value : attempt;
      if (!current() || runtime.active !== active) return;
      renderControls(runtime.offlineEconomy ?? ok(null));
      repairStatus.textContent = result.userMessage ?? (result.ok ?
        repairMode ? "現在の配布では利用できない抽選があります。" : "抽選データを確認しました。"
        : result.error);
    } finally {
      repairing = false;
      if (current() && runtime.active === active) renderControls(runtime.offlineEconomy ?? ok(null));
    }
  };
  return ui;
}
