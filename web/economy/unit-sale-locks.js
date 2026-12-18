import {boundary} from "../shared/io.js";
import {setOwnedSaleLocks} from "./offline-economy.js";

export function installUnitSaleLocks(panel, {readOwnedList, readNames, current, sell, refresh}) {
  if (!panel || !readOwnedList) return null;
  const selection = panel.querySelector("select");
  const lock = panel.querySelector("[data-sale-lock]");
  const unlock = panel.querySelector("[data-sale-unlock]");
  const sale = panel.querySelector("[data-unit-sell]");
  const status = panel.querySelector("[role=status]");
  let request;
  let records = new Map();
  let busy = false;

  function renderControls() {
    const chosen = selection.selectedOptions.length > 0;
    selection.disabled = busy;
    lock.disabled = unlock.disabled = busy || !chosen;
    if (sale) sale.disabled = busy || !chosen || !sell;
  }

  async function sellSelected() {
    if (busy || !current() || !panel.open) return;
    const selected = Array.from(selection.selectedOptions, option => records.get(option.value));
    if (!selected.length || selected.some(record => !record)) return;
    const items = selected.map(({owned_instance_id, character_id}) => ({owned_instance_id, character_id}));
    const revision = selected[0].inventory_revision;
    const ticket = request;
    const active = () => request === ticket && current() && panel.open;
    busy = true;
    renderControls();
    const quoted = await boundary(() => sell(items, revision, null, active));
    if (!active()) return;
    const quote = quoted.ok ? quoted.value : quoted;
    if (!quote.ok) { await load(quote.error); return; }
    if (!window.confirm(`${items.length} 体を売却しますか？ 合計Gold: ${quote.value.gold}`)) {
      busy = false;
      renderControls();
      return;
    }
    const attempted = await boundary(() => sell(items, revision, quote.value, active));
    const result = attempted.ok ? attempted.value : attempted;
    if (!active()) return;
    await refresh(result.kind === "recovery_required");
    if (active()) await load(result.ok ? `${items.length} 体を売却しました。` : result.error);
  }

  async function load(message = "") {
    const ticket = request = Symbol();
    const active = () => request === ticket && current() && panel.open;
    busy = true;
    records.clear();
    selection.replaceChildren();
    renderControls();
    const list = await boundary(() => readOwnedList({include_sale_locks:true}));
    if (!active()) return;
    const result = list.ok ? list.value : list;
    if (result.ok) {
      const names = await boundary(readNames);
      if (!active()) return;
      const labels = new Map((names.ok ? names.value : []).map(({character_id, name}) => [character_id, name]));
      for (const record of result.value) {
        const option = panel.ownerDocument.createElement("option");
        const {owned_instance_id, character_id, sale_locked} = record;
        option.value = String(owned_instance_id);
        const name = labels.get(character_id) ?? `Character ID ${character_id}`;
        option.textContent = `${name}・所持個体 ${owned_instance_id}${sale_locked ? "・ロック中" : ""}`;
        selection.append(option);
        records.set(option.value, record);
      }
    }
    status.textContent = result.ok ? message : result.error;
    busy = false;
    renderControls();
  }

  async function apply(locked) {
    if (busy || !current() || !panel.open) return;
    const selected = Array.from(selection.selectedOptions, option => records.get(option.value));
    if (!selected.length || selected.some(record => !record)) return;
    const ticket = request;
    const active = () => request === ticket && current() && panel.open;
    busy = true;
    renderControls();
    const result = await boundary(() => setOwnedSaleLocks(selected.map(record => ({
      owned_instance_id:record.owned_instance_id, character_id:record.character_id, locked:record.sale_locked,
    })), locked, selected[0].inventory_revision, active));
    if (active()) await load(result.ok ? `${selected.length} 件の売却ロックを更新しました。` : result.error);
  }

  panel.ontoggle = () => { if (panel.open && current()) void load(); };
  selection.onchange = renderControls;
  lock.onclick = () => apply(true);
  unlock.onclick = () => apply(false);
  if (sale) sale.onclick = sellSelected;
  renderControls();
  return {reset() {
    request = null;
    panel.open = false;
    records.clear();
    selection.replaceChildren();
    busy = false;
    status.textContent = "";
    renderControls();
  }};
}
