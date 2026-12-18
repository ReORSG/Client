export async function chooseWaitingAssets(items, importDialog, retry = false) {
  const dialog = document.querySelector("#recovery-ready-selection");
  if (dialog.open) return null;
  const list = document.querySelector("#recovery-ready-items");
  const status = document.querySelector("#recovery-ready-status");
  const previous = document.querySelector("#recovery-ready-prev");
  const next = document.querySelector("#recovery-ready-next");
  const apply = document.querySelector("#recovery-ready-apply");
  document.querySelector("#recovery-ready-title").textContent = retry ? "再試行する素材を選択" : "配置する素材を選択";
  apply.textContent = retry ? "選択した素材を再試行" : "選択した素材を配置";
  const selected = new Set();
  const pageSize = 25;
  let offset = 0;
  const updateStatus = () => {
    status.textContent = `${offset + 1}–${Math.min(offset + pageSize, items.length)} / ${items.length} 件、選択 ${selected.size} 件`;
    apply.disabled = selected.size === 0;
  };
  const render = () => {
    list.replaceChildren(...items.slice(offset, offset + pageSize).map(item => {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = selected.has(item.import_id);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(item.import_id);
        else selected.delete(item.import_id);
        updateStatus();
      };
      label.append(checkbox, ` ${item.source_relative_path}（${item.size_bytes.toLocaleString("ja-JP")} バイト）`);
      const row = document.createElement("p");
      row.append(label);
      return row;
    }));
    previous.disabled = offset === 0;
    next.disabled = offset + pageSize >= items.length;
    updateStatus();
  };
  previous.onclick = () => { offset -= pageSize; render(); };
  next.onclick = () => { offset += pageSize; render(); };
  render();
  return await importDialog(dialog) === "apply" && selected.size ? [...selected] : null;
}
