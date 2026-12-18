const sorts = [
  ["party", "パーティ", false], ["acquisition", "入手時間", true], ["rarity", "レアリティ", true],
  ["level", "Lv", true], ["ep", "EpLv", true], ["ability", "アビリティ", true],
  ["limit_break", "限界突破", true], ["bp", "BP", true], ["hp", "HP", true],
  ["attack", "攻撃", true], ["defense", "防御", true], ["speed", "速度", true],
  ["name", "名前", true], ["follower", "従者", false], ["total", "総合", false],
];
const displays = ["name", "ep", "limit_break", "level", "hp", "attack", "defense", "speed", "bp", "ability"]
  .map(key => sorts.find(([item]) => item === key));

export function installUnitListOptions(panel, apply) {
  if (!panel) return null;
  const sortOptions = panel.querySelector("[data-unit-sort]");
  const direction = panel.querySelector("[data-unit-direction]");
  const display = panel.querySelector("[data-unit-display]");
  const attributes = [...panel.querySelectorAll("[data-unit-attribute]")];
  const defaults = {sort:null, attribute:null, descending:false, display:"name"};
  let options = defaults;
  let active;
  const buttons = sorts.map(([key, label, supported]) => {
    const button = panel.ownerDocument.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = !supported;
    if (!supported) button.title = "比較条件の確定待ち";
    button.onclick = () => update({...options, sort:key, descending:false});
    return [key, button];
  });
  sortOptions.replaceChildren(...buttons.map(([, button]) => button));
  function render() {
    for (const [key, button] of buttons) button.setAttribute("aria-pressed", String(options.sort === key));
    for (const button of attributes) button.setAttribute("aria-pressed",
      String(button.dataset.unitAttribute === (options.attribute === null ? "all" : String(options.attribute))));
    direction.textContent = options.descending ? "降順" : "昇順";
    if (display) display.textContent = `表示項目 ${displays.find(([key]) => key === options.display)[1]}`;
  }
  async function update(requested) {
    const request = Symbol();
    active = request;
    const stillCurrent = () => active === request;
    if (await apply(requested, stillCurrent) && stillCurrent()) {
      options = requested;
      render();
    }
  }
  direction.onclick = () => update({...options, descending:!options.descending});
  if (display) display.onclick = () => {
    const index = displays.findIndex(([key]) => key === options.display);
    return update({...options, display:displays[(index + 1) % displays.length][0]});
  };
  for (const button of attributes) button.onclick = () => update({...options,
    attribute:button.dataset.unitAttribute === "all" ? null : Number(button.dataset.unitAttribute)});
  render();
  return {
    reset() { active = null; options = defaults; render(); },
    refresh() { return update(options); },
  };
}
