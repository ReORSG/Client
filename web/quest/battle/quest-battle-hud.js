import {portraitRect} from "../../graphics/scene-geometry.js";

const panelNames = {0: "通常", 1: "ゲージ＋50", 5: "攻撃×1.5", 6: "攻撃×2"};
const statusNames = ["毒", "暗闇", "沈黙", "範囲攻撃不可", "昏睡"];
const skillDragMargin = 24;
const portraitPixels = 96;

function renderWait(label, actor) {
  const defeated = actor.hp <= 0;
  label.textContent = defeated ? "戦闘不能" : actor.normal_reserved ? "予約済み" : String(actor.wait_number ?? "");
  label.hidden = label.textContent === "";
}

function showHp(control, actor, value) {
  control.max = actor.max_hp || 1;
  control.value = value;
  control.setAttribute("data-critical", String(actor.critical_hp === true));
}

function allyControls(document, id, submit, hasSkill) {
  const row = document.createElement("li");
  const attack = document.createElement("button");
  const portrait = document.createElement("canvas");
  const attackLabel = document.createElement("span");
  const skill = hasSkill ? document.createElement("button") : null;
  const hp = document.createElement("progress");
  const gauge = document.createElement("progress");
  const wait = document.createElement("span");
  wait.className = "quest-ally-wait";
  const gestures = new Map();
  const finish = pointer => {
    const held = gestures.delete(pointer);
    if (held && skill.hasPointerCapture(pointer)) skill.releasePointerCapture(pointer);
  };
  const cancel = () => {
    for (const pointer of gestures.keys()) finish(pointer);
  };
  attack.type = "button";
  attack.className = "quest-ally-attack";
  portrait.className = "quest-ally-portrait";
  portrait.hidden = true;
  portrait.setAttribute("aria-hidden", "true");
  attack.append(portrait, attackLabel);
  hp.setAttribute("aria-label", "HP");
  gauge.setAttribute("aria-label", "Skill ゲージ");
  attack.onclick = () => { if (!attack.disabled) submit("normal", id); };
  if (skill) {
    skill.type = "button";
    skill.textContent = "Skill";
    skill.className = "quest-skill-drag";
    skill.setAttribute("aria-label", "Skill を左へドラッグして予約");
    skill.onpointerdown = event => {
      if (skill.disabled || event.button !== 0 || gestures.has(event.pointerId)) return;
      skill.setPointerCapture(event.pointerId);
      gestures.set(event.pointerId, skill.getBoundingClientRect().left - skillDragMargin);
    };
    const confirmDrag = event => {
      const boundary = gestures.get(event.pointerId);
      if (boundary === undefined || (event.clientX > boundary &&
          !(event.getCoalescedEvents?.() ?? []).some(sample => sample.clientX <= boundary))) return;
      finish(event.pointerId);
      if (!skill.disabled) submit("skill", id);
    };
    skill.onpointermove = confirmDrag;
    skill.onpointerup = event => {
      confirmDrag(event);
      finish(event.pointerId);
    };
    skill.onpointercancel = skill.onlostpointercapture = event => finish(event.pointerId);
    row.append(skill);
  }
  row.append(attack, gauge, hp, wait);
  return {row, attack, attackLabel, portrait, skill, hp, gauge, wait, cancel};
}

export class QuestBattleHud {
  #previous = null;
  #inputAvailable = true;
  #speed = 1;
  #waveIndex = null;
  #runId = null;
  #allies = new Map();
  #enemies = new Map();
  #queueText = null;
  #deferredHp = new Map();
  constructor(panel, changeOption, submit, preparedPortrait = () => undefined) {
    this.panel = panel;
    this.wave = panel.querySelector("#quest-battle-wave");
    this.combo = panel.querySelector("#quest-battle-combo");
    this.drops = panel.querySelector("#quest-battle-drops");
    this.revival = panel.querySelector("#quest-battle-revival");
    this.panels = panel.querySelector("#quest-battle-panels");
    this.skillQueue = panel.querySelector("#quest-battle-skill-queue");
    this.auto = panel.querySelector("#quest-battle-auto");
    this.speed = panel.querySelector("#quest-battle-speed");
    this.party = panel.querySelector("#quest-battle-allies");
    this.enemies = panel.querySelector("#quest-battle-enemies");
    this.submit = submit;
    this.preparedPortrait = preparedPortrait;
    this.auto.onclick = () => { if (!this.auto.disabled) changeOption("auto"); };
    this.speed.onclick = () => { if (!this.speed.disabled) changeOption("speed"); };
  }

  render(serialized, inputAvailable = true) {
    if (serialized === this.#previous && inputAvailable === this.#inputAvailable) return this.#speed;
    this.#previous = serialized;
    this.#inputAvailable = inputAvailable;
    this.panel.hidden = serialized === null;
    if (serialized === null) {
      this.#deferredHp.clear();
      this.revival.hidden = true;
      this.#speed = 1;
      this.#waveIndex = null;
      this.#runId = null;
      this.#renderAllies([]);
      this.#renderEnemies([]);
      return this.#speed;
    }
    const battle = JSON.parse(serialized);
    if (this.#runId !== battle.quest_run_id || this.#waveIndex !== battle.wave_index) {
      this.cancelGestures();
      this.revival.hidden = true;
      this.#deferredHp.clear();
    }
    this.#runId = battle.quest_run_id;
    this.#waveIndex = battle.wave_index;
    this.#speed = battle.speed_multiplier;
    this.wave.textContent = `Wave ${battle.wave_index}/${battle.wave_count}`;
    this.combo.textContent = `コンボ ${battle.ally_hit_combo}`;
    this.drops.textContent = `ドロップ ${battle.drop_count}`;
    this.#renderQueues(battle.panels, battle.skill_queue);
    this.auto.setAttribute("aria-pressed", String(battle.auto_mode === "auto"));
    const acceptsInput = inputAvailable && battle.accepts_input;
    this.auto.disabled = this.speed.disabled = !acceptsInput;
    this.speed.textContent = `速度 ${this.#speed}倍`;
    this.#renderAllies(battle.allies, acceptsInput);
    this.#renderEnemies(battle.enemies);
    return this.#speed;
  }

  presentRevivalEvents(batch) {
    for (const {instance_id, events} of batch) {
      const hpUpdate = events.find(event => event.kind === "hpUpdate");
      if (!hpUpdate || !this.#deferredHp.delete(instance_id)) continue;
      const controls = this.#allies.get(instance_id) ?? this.#enemies.get(instance_id);
      if (controls) controls.hp.value = hpUpdate.hp;
      this.#previous = undefined;
    }
    const recoveries = batch.flatMap(({events}) =>
      events.filter(event => event.kind === "recoveryNumber").map(event => `HP ＋${event.value}`));
    if (!recoveries.length) return;
    this.revival.textContent = recoveries.join(" ／ ");
    this.revival.hidden = false;
  }

  deferRevivalHp({instance_id, previous_hp}) {
    this.#deferredHp.set(instance_id, previous_hp);
    this.#previous = undefined;
  }

  #renderQueues(panels, skills) {
    const key = JSON.stringify([panels,skills]);
    if (key === this.#queueText) return;
    this.#queueText = key;
    const render = (list, labels) => {
      const document = list.ownerDocument;
      list.replaceChildren(...labels.map(label => {
        const item = document.createElement("li");
        item.textContent = label;
        return item;
      }));
    };
    render(this.panels, panels.map(({type, actor}) =>
      `${panelNames[type]} · ${actor ? actor.ally ? `味方 ID ${actor.id}` : `Enemy #${actor.id}` : "空き"}`));
    render(this.skillQueue, skills.map(({skill_id, uf}) => `${uf ? "UF" : "Skill"} ID ${skill_id}`));
    this.skillQueue.hidden = skills.length === 0;
  }

  #renderEnemies(enemies) {
    const ids = new Set(enemies.map(enemy => enemy.instance_id));
    for (const [id, controls] of this.#enemies) {
      if (ids.has(id)) continue;
      controls.row.remove();
      this.#enemies.delete(id);
    }
    const document = this.enemies.ownerDocument;
    for (const enemy of enemies) {
      let controls = this.#enemies.get(enemy.instance_id);
      if (!controls) {
        const row = document.createElement("li");
        const label = document.createElement("span");
        const hp = document.createElement("progress");
        const status = document.createElement("span");
        const wait = document.createElement("span");
        row.append(label, hp, status, wait);
        this.enemies.append(row);
        controls = {row, label, hp, status, wait};
        this.#enemies.set(enemy.instance_id, controls);
      }
      controls.label.textContent = `Enemy #${enemy.id}`;
      controls.hp.setAttribute("aria-label", `Enemy #${enemy.id} の HP`);
      showHp(controls.hp, enemy, this.#deferredHp.get(enemy.instance_id) ?? enemy.hp);
      controls.hp.hidden = controls.status.hidden = enemy.retired === true;
      controls.status.textContent = enemy.statuses.map(id => statusNames[id]).join("・");
      renderWait(controls.wait, enemy);
    }
  }

  #renderAllies(allies, acceptsInput) {
    const ids = new Set(allies.map(ally => ally.instance_id));
    for (const [id, controls] of this.#allies) {
      if (ids.has(id)) continue;
      controls.cancel();
      controls.row.remove();
      this.#allies.delete(id);
    }
    for (const ally of allies) {
      let controls = this.#allies.get(ally.instance_id);
      if (!controls) {
        controls = allyControls(this.party.ownerDocument, ally.instance_id, this.submit, ally.skill_gauge_max > 0);
        this.#allies.set(ally.instance_id, controls);
        this.party.append(controls.row);
      }
      if (controls.portrait.hidden) this.#drawPortrait(controls.portrait, this.preparedPortrait());
      controls.attackLabel.textContent = `Character #${ally.id}`;
      controls.attack.disabled = !acceptsInput || !ally.normal_ready;
      if (controls.skill) {
        controls.skill.hidden = !ally.skill_ready;
        controls.skill.disabled = !acceptsInput || !ally.skill_ready;
        if (controls.skill.disabled) controls.cancel();
      }
      showHp(controls.hp, ally, this.#deferredHp.get(ally.instance_id) ?? ally.hp);
      controls.gauge.max = ally.skill_gauge_max || 1;
      controls.gauge.value = ally.skill_gauge_max > 0 ? ally.skill_gauge : 0;
      renderWait(controls.wait, ally);
    }
  }

  #drawPortrait(canvas, portrait) {
    if (!portrait) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const rectangle = portraitRect(portrait, portraitPixels);
    if (!rectangle.ok) return;
    canvas.width = canvas.height = portraitPixels;
    context.drawImage(portrait, ...rectangle.value);
    canvas.hidden = false;
  }

  cancelGestures() {
    for (const controls of this.#allies.values()) controls.cancel();
  }

  destroy() {
    this.render(null);
    this.auto.onclick = this.speed.onclick = null;
  }
}
