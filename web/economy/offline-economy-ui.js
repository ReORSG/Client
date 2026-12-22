import {boundary, fail, ok} from "../shared/io.js";
import {explainChangedDrawQuote, inventorySyncError, receiptReadError} from "./economy-errors.js";
import {characterLists} from "./character-lists.js";
import {CHARACTER_LIST_SCENE} from "./character-list-scene.js";
import {installUnitListOptions} from "./unit-list-options.js";
import {installUnitSaleLocks} from "./unit-sale-locks.js";
import {prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt} from "./offline-economy.js";

export function installOfflineEconomyUI(runtime, {current, showError, repairGameData,
  selectOwned = null, readOwnedCard = null, readOwnedList = null, renderOwnedIcons = null,
  prepareInventoryRead = null, sceneCards = null,
  readDrawReceipt = readOfflineDrawReceipt, readDrawHistory = readOfflineDrawHistory}) {
  const controls = document.querySelector("#offline-gacha-controls");
  const drawProgress = controls.querySelector("[data-gacha-draw-progress]");
  const bindingStatus = controls.querySelector("[data-gacha-binding-status]");
  const repair = controls.querySelector("[data-gacha-data-repair]");
  const repairStatus = controls.querySelector("[data-gacha-data-status]");
  const recoveryStatus = controls.querySelector("[data-gacha-recovery-status]");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  const inventory = document.querySelector("#offline-gacha-inventory");
  const owned = inventory.querySelector("ol");
  if (sceneCards) inventory.dataset.sceneCards = "";
  const inventoryStatus = inventory.querySelector("[role=status]");
  const inventoryReadRetry = inventory.querySelector("#offline-unit-inventory-retry");
  const enhancementStatus = document.querySelector("#offline-unit-enhancement-status");
  const characters = characterLists(() => runtime.gameAssets, showError, current, renderOwnedIcons);
  const displayedDraws = new Map();
  const saleLocks = installUnitSaleLocks(inventory.querySelector("#offline-unit-sale-locks"), {
    readOwnedList,
    readNames:() => runtime.gameAssets.characterChoices(),
    current:() => current() && scene === CHARACTER_LIST_SCENE,
    sell:(...args) => runtime.gameAssets.ownedSale(...args),
    refresh:repair => refreshOfflineEconomy(null, !repair),
  });
  const listOptions = readOwnedList ? installUnitListOptions(document.getElementById("offline-unit-order"), async (options, stillCurrent) => {
    const visit = sceneVisit;
    if (scene !== CHARACTER_LIST_SCENE || !runtime.offlineEconomy?.value?.owned) return false;
    const attempted = await boundary(() => readOwnedList(options));
    const result = attempted.ok ? attempted.value : attempted;
    if (!current() || sceneVisit !== visit || !stillCurrent()) return false;
    if (!result.ok) {
      inventoryStatus.textContent = result.error;
      return false;
    }
    if (sceneCards) sceneCards.setRecords(result.value);
    else characters.render(owned, result.value, selectOwned, readOwnedCard);
    inventoryStatus.textContent = `表示 ${result.value.length} 件`;
    return true;
  }) : null;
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
  const operationInProgress = () => drawing || repairing || economyRefresh !== null;
  const needsInventoryRecovery = economy => economy?.ok && economy.value?.inventory?.ok === false;
  function showDrawProgress(message) {
    drawProgress.hidden = !message;
    drawProgress.textContent = message;
  }
  function renderControls(economy) {
    displayedDraws.clear();
    const snapshot = economy.ok ? economy.value : null;
    const ownedSlots = snapshot?.owned?.filter(record => record.owned_instance_id > 0).length;
    const free = ownedSlots === undefined ? null : snapshot.owned.length - ownedSlots;
    const busy = operationInProgress();
    const issues = new Set();
    const buttons = runtime.gameAssets?.gachaButtonNames() ?? [];
    const bound = new Set(buttons.filter(name => runtime.hasSceneAction?.("gacha/gacha_top", name)));
    for (const name of buttons) {
      const input = runtime.gameAssets?.gachaButtonDraw(name, snapshot?.balances?.[3] ?? 0);
      if (!input?.ok) continue;
      const {kind, id, draws, item_id, cost} = input.value;
      const ready = runtime.gameAssets.gachaReady(kind, id);
      if (!ready.ok) issues.add(ready.kind);
      const available = !needsInventoryRecovery(economy) && ready.ok && free !== null &&
        snapshot?.balances && draws > 0 && snapshot.balances[item_id] >= cost && free >= draws;
      if (bound.has(name)) {
        displayedDraws.set(name, input.value);
        if (runtime.active?.scene === "gacha/gacha_top")
          runtime.setButtonEnabled?.(runtime.active, `ui.button.${name}`, !busy && Boolean(available));
      }
    }
    bindingStatus.hidden = bound.size === buttons.length;
    bindingStatus.textContent = bound.size === 0 ? "この配布では抽選ボタンを利用できません。"
      : bound.size < buttons.length ? "この配布では一部の抽選ボタンを利用できません。" : "";
    repairMode = ["missing", "corrupt", "unavailable"].some(kind => issues.has(kind)) ? "download"
      : issues.has("invalid_published_data") ? "revision" : null;
    repair.hidden = !repairMode;
    repair.disabled = busy;
    repair.textContent = repairMode === "revision" ? "抽選データの修正版を確認" : "抽選データを再取得";
  }
  function renderRecovery(economy) {
    const syncFailure = needsInventoryRecovery(economy) ? economy.value.inventory : null;
    const lookupFailure = economy.ok ? economy.value?.lookupFailure : null;
    const missing = lookupFailure?.kind === "receipt_missing";
    recoveryStatus.textContent = syncFailure
      ? inventorySyncError(syncFailure, "所持データの同期を再試行してください。")
      : lookupFailure ? receiptReadError(lookupFailure, "確定済みのガチャ結果を確認できませんでした。") : "";
    recoveryStatus.hidden = !recoveryStatus.textContent;
    inventoryRetry.hidden = !syncFailure && (!lookupFailure || missing);
    inventoryRetry.textContent = syncFailure ? "所持データの同期を再試行" : "確定処理の確認を再試行";
  }
  function renderEconomy(economy) {
    renderControls(economy);
    renderRecovery(economy);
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
    if (sceneCards) {
      if (!snapshot) sceneCards.setRecords([]);
    } else characters.render(owned, records, selectOwned, readOwnedCard);
  }
  const refreshOfflineEconomy = (operationId = null, viewOnly = false) => {
    const visit = sceneVisit;
    const source = runtime.gameAssets;
    const valid = () => current() && sceneVisit === visit && runtime.gameAssets === source;
    if (operationId !== null) {
      if (economyRefresh && readingDrawReceipt === operationId && pendingDrawReceipt === operationId)
        return economyRefresh;
      pendingDrawReceipt = operationId;
      if (economyRefresh) return economyRefresh.then(() => !valid() || pendingDrawReceipt === null
        ? undefined : refreshOfflineEconomy(null, viewOnly));
    }
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    if (scene === CHARACTER_LIST_SCENE) {
      inventoryReadRetry.disabled = true;
      inventoryStatus.textContent = "確定済みの所持データを確認しています。";
    }
    repair.disabled = true;
    const receiptId = readingDrawReceipt = pendingDrawReceipt;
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
        if (scene === CHARACTER_LIST_SCENE) renderInventory(runtime.offlineEconomy);
        return;
      }
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      if (scene === "gacha/gacha_top") renderEconomy(economy);
      if (scene === CHARACTER_LIST_SCENE) {
        renderInventory(economy);
        if (sceneCards && economy.ok && economy.value?.owned) await listOptions?.refresh();
      }
    })().finally(() => {
      economyRefresh = null;
      readingDrawReceipt = null;
      if (current()) inventoryRetry.disabled = false;
      if (valid() && scene === CHARACTER_LIST_SCENE) inventoryReadRetry.disabled = false;
      if (scene === "gacha/gacha_top" && current() && runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
    });
    return economyRefresh;
  };
  inventoryReadRetry.onclick = () => {
    if (scene === CHARACTER_LIST_SCENE && current()) return refreshOfflineEconomy(null, true);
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
      return (scene === "gacha/gacha_top" || scene === CHARACTER_LIST_SCENE) && operationInProgress()
        ? fail("所持データまたはガチャの処理が終わるまでお待ちください。") : ok(null);
    },
    async drawFromScene(name) {
      const active = runtime.active;
      const assets = runtime.gameAssets;
      const stillDisplayed = () => current() && active?.scene === "gacha/gacha_top" && runtime.active === active && runtime.gameAssets === assets;
      if (!stillDisplayed() || operationInProgress()) return fail("ガチャを実行できません。");
      if (needsInventoryRecovery(runtime.offlineEconomy)) {
        renderEconomy(runtime.offlineEconomy);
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
      const returningToList = scene === "unit_detail" && name === CHARACTER_LIST_SCENE;
      if (scene === CHARACTER_LIST_SCENE && name === "unit_detail") listScroll = sceneCards?.offset ?? owned.scrollTop;
      else if (!returningToList) {
        listScroll = 0;
        listOptions?.reset();
      }
      pendingDrawReceipt = null;
      displayedDraws.clear();
      scene = name;
      sceneCards?.clear();
      if (sceneCards) sceneCards.setOffset(returningToList ? listScroll : 0);
      repairStatus.textContent = "";
      showDrawProgress("");
      inventory.hidden = scene !== CHARACTER_LIST_SCENE;
      if (sceneCards) owned.hidden = true;
      enhancementStatus.hidden = scene !== "unit_enhance";
      inventoryReadRetry.hidden = true;
      controls.hidden = scene !== "gacha/gacha_top";
      characters.clear(owned);
      characters.reset();
      if (scene === "gacha/gacha_top") {
        renderEconomy(ok({inventory:ok(null), latestDraw:null}));
      }
      if (scene === CHARACTER_LIST_SCENE) {
        inventoryStatus.textContent = "確定済みの所持データを確認しています。";
      }
      if (scene === "gacha/gacha_top" || scene === CHARACTER_LIST_SCENE) {
        queueMicrotask(async () => {
          if (economyRefresh) await economyRefresh;
          if (sceneVisit === visit && current() && runtime.active?.scene === name) {
            await refreshOfflineEconomy(null, true);
            if (name === CHARACTER_LIST_SCENE && sceneVisit === visit && current()) {
              if (!sceneCards) await listOptions?.refresh();
              if (!sceneCards && returningToList && sceneVisit === visit && current()) owned.scrollTop = listScroll;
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
      inventoryRetry.onclick = inventoryReadRetry.onclick = null;
      repair.onclick = null;
      characters.clear(owned);
      characters.reset();
      sceneCards?.dispose();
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
