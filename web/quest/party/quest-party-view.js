import {boundary, fail} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";

function draftIdentity({formation_id, members}) {
  return JSON.stringify([formation_id, members.map(member =>
    [member.character_id, member.position_no, member.ability_ids])]);
}

function options(select, choices, selected, empty) {
  const document = select.ownerDocument;
  const values = [[empty.value, empty.label], ...choices];
  select.replaceChildren(...values.map(([id, name]) => {
    const option = document.createElement("option");
    option.value = String(id);
    option.textContent = name;
    return option;
  }));
  select.value = String(selected ?? empty.value);
  if (select.selectedIndex < 0) select.selectedIndex = 0;
}

export class QuestPartyView {
  #edit = null;

  constructor(panel, storage, sources, onSaved, catalogRevision = () => null, recoveryReadOnly = () => false,
    summarize) {
    this.panel = panel;
    this.storage = storage;
    this.sources = sources;
    this.onSaved = onSaved;
    this.catalogRevision = catalogRevision;
    this.recoveryReadOnly = recoveryReadOnly;
    this.summarize = summarize;
    this.summary = panel.querySelector("[data-party-summary]");
    this.formation = panel.querySelector("select");
    this.members = panel.querySelector("[data-party-members]");
    this.status = panel.querySelector("[role=status]");
    this.save = panel.querySelector("[data-party-save]");
    this.replace = panel.querySelector("[data-party-replace]");
    this.formation.onchange = () => {
      if (this.formation.value === "") {
        this.formation.value = String(this.#edit?.draft?.formation_id ?? "");
        return;
      }
      const id = Number(this.formation.value);
      this.#apply({type:"formation", id});
    };
    this.save.onclick = () => this.saveParty();
    this.replace.onclick = () => this.open(true);
    this.discard = panel.querySelector("[data-party-discard]");
    this.discard.onclick = () => {
      const edit = this.#edit;
      if (!edit?.dirty || edit.saving) return;
      edit.draft = edit.original;
      edit.dirty = false;
      this.discard.hidden = true;
      this.formation.value = String(edit.draft.formation_id ?? "");
      if (!edit.conflict) {
        this.#renderRows();
        this.status.textContent = "未保存の変更を破棄しました。";
      }
    };
    this.reload = panel.querySelector("[data-party-reload]");
    this.reload.onclick = () => {
      if (this.reload.hidden || this.#edit?.saving) return;
      this.close();
      return this.open();
    };
  }

  get editing() { return this.#edit !== null; }

  requestClose() {
    if (this.#edit?.saving) return fail("編成を保存中です。");
    if (this.#edit?.dirty) {
      this.status.textContent = "編成に未保存の変更があります。保存、破棄、または編集を続けてください。";
      this.discard.hidden = false;
      return fail(this.status.textContent);
    }
    return {ok:true};
  }

  async open(replace = false) {
    if (this.#edit?.token) return {ok:true};
    const edit = {revision:this.catalogRevision()};
    this.#edit = edit;
    this.panel.hidden = false;
    this.formation.disabled = this.save.disabled = true;
    this.replace.hidden = true;
    this.discard.hidden = true;
    this.reload.hidden = true;
    this.members.replaceChildren();
    this.status.textContent = "";
    const loaded = await boundary(() => this.sources());
    const catalog = loaded.ok ? loaded.value : loaded;
    if (this.#edit !== edit) return fail("編成の編集画面が変わりました。");
    const opened = catalog.ok ? replace ? await this.storage.beginUnsupportedPartyEdit()
      : await this.storage.beginEdit() : catalog;
    if (this.#edit !== edit) return fail("編成の編集画面が変わりました。");
    const conflict = this.#catalogConflict(edit);
    if (conflict) return conflict;
    if (!opened.ok) {
      this.status.textContent = opened.error;
      this.replace.hidden = opened.code !== "QUEST_PARTY_SCHEMA_UNSUPPORTED";
      return opened;
    }
    Object.assign(edit, catalog.value, {replace, token:replace ? opened.value : opened.value.token});
    const party = replace ? null : opened.value.party;
    edit.draft = {formation_id:party?.formation_id ?? null, members:party?.members ?? []};
    edit.original = edit.draft;
    options(this.formation, edit.formations.map(item => [item.formation_id, item.name]),
      party?.formation_id, {value:"",label:"陣形を選択"});
    this.formation.disabled = false;
    this.#renderRows();
    return opened;
  }

  #apply(action) {
    const edit = this.#edit;
    if (!edit?.draft || edit.saving || edit.conflict) return;
    if (this.#catalogConflict(edit)) {
      this.formation.value = String(edit.draft.formation_id ?? "");
      return;
    }
    const formation = edit.formations.find(item =>
      item.formation_id === (action.type === "formation" ? action.id : edit.draft.formation_id));
    const result = JSON.parse(rustCore().quest_party_members_edit(
      JSON.stringify([edit.draft, action, formation?.positions ?? []])));
    if (result.ok) {
      edit.draft = result.value;
      edit.dirty = draftIdentity(edit.draft) !== draftIdentity(edit.original);
    }
    this.status.textContent = result.ok ? "" : result.error;
    this.formation.value = String(edit.draft.formation_id ?? "");
    this.#renderRows();
  }

  #renderRows() {
    const {formations, characters, abilities, draft} = this.#edit;
    const positions = formations.find(item => item.formation_id === draft.formation_id)?.positions ?? [];
    const document = this.members.ownerDocument;
    const invalid = draft.members.map(member => member.position_no).filter(position => !positions.includes(position));
    const rows = [...positions, ...invalid].map(positionNo => {
      const member = draft.members.find(member => member.position_no === positionNo);
      const row = document.createElement("fieldset");
      const legend = document.createElement("legend");
      const available = positions.includes(positionNo);
      legend.textContent = available ? `位置 ${positionNo}` : `位置 ${positionNo}（解除のみ）`;
      row.append(legend);
      const field = title => {
        const label = document.createElement("label");
        label.textContent = title + " ";
        const select = document.createElement("select");
        label.append(select);
        row.append(label);
        return select;
      };
      if (available) {
        const character = field(member ? "キャラクターを置換" : "キャラクターを追加");
        options(character, characters.map(item => [item.character_id, item.label]), null,
          {value:"",label:"配置なし"});
        character.onchange = () => {
          if (character.value !== "") this.#apply({type:"add", position:positionNo, character:Number(character.value)});
        };
      }
      if (!member) return row;
      const actor = characters.find(item => item.character_id === member.character_id);
      const name = document.createElement("span");
      name.textContent = actor?.label ?? `Character ID ${member.character_id}`;
      row.append(name);
      if (available) member.ability_ids.forEach((ability, slot) => {
        const other = abilities.find(item => item.ability_id === member.ability_ids[1 - slot]);
        const compatible = abilities.filter(item => actor && item.ability_id !== 0 &&
          item.ability_id !== other?.ability_id && (!other?.effect_group || item.effect_group !== other.effect_group) &&
          item.allowed_attributes.includes(actor.attribute)).map(item => [
          item.ability_id, item.description ? `${item.name} — ${item.description}` : item.name,
        ]);
        const select = field(`Ability ${slot + 1}`);
        options(select, compatible, ability, {value:0,label:"未装備"});
        select.onchange = () => this.#apply({type:"equip", position:positionNo, slot, ability:Number(select.value)});
      });
      if (available) {
        const move = field("移動・入替");
        options(move, positions.filter(to => to !== positionNo).map(to => [to, `位置 ${to}`]), null,
          {value:"",label:"移動先を選択"});
        move.onchange = () => {
          if (move.value !== "") this.#apply({type:"move", from:positionNo, to:Number(move.value)});
        };
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "解除";
      remove.onclick = () => this.#apply({type:"remove", position:positionNo});
      row.append(remove);
      return row;
    });
    this.members.replaceChildren(...rows);
    if (this.summarize) {
      const summary = this.summarize(draft.members);
      this.summary.textContent = summary.ok
        ? `Rank ${summary.value.rank ?? "—"}・BP ${summary.value.bp}・HP ${summary.value.hp}・攻撃 ${summary.value.attack}・防御 ${summary.value.defense}`
        : summary.error;
    }
    this.save.disabled = !draft.members.length || invalid.length > 0;
  }

  async saveParty() {
    if (this.recoveryReadOnly()) {
      this.status.textContent = "クエストの安全な停止を確認できないため、編成を保存できません。";
      return fail(this.status.textContent);
    }
    const edit = this.#edit;
    if (!edit?.token || this.save.disabled) return fail("保存する編成を選んでください。");
    const conflict = this.#catalogConflict(edit);
    if (conflict) return conflict;
    const snapshot = edit.draft;
    edit.saving = true;
    this.save.disabled = this.formation.disabled = this.members.disabled = true;
    const result = await boundary(() => edit.replace
      ? this.storage.saveUnsupportedPartyEdit(snapshot, edit.token)
      : this.storage.save(snapshot, edit.token));
    const saved = result.ok ? result.value : result;
    if (saved.ok) this.onSaved(saved);
    if (this.#edit !== edit) return saved;
    edit.saving = false;
    if (saved.ok) {
      edit.replace = false;
      edit.original = snapshot;
      edit.dirty = false;
      this.discard.hidden = true;
      this.status.textContent = "編成を保存しました。";
      this.save.disabled = this.formation.disabled = this.members.disabled = false;
    } else {
      this.status.textContent = saved.error;
      this.save.disabled = this.formation.disabled = this.members.disabled = false;
      if (saved.code === "QUEST_PARTY_CONFLICT" || saved.kind === "recovery_required")
        this.#showConflict(saved);
    }
    return saved;
  }

  #catalogConflict(edit) {
    if (edit.revision === this.catalogRevision()) return null;
    const result = {...fail("配布データが切り替わりました。"), code:"QUEST_PARTY_CONFLICT"};
    this.#showConflict(result);
    return result;
  }

  #showConflict(result) {
    this.#edit.conflict = true;
    this.save.disabled = this.formation.disabled = this.members.disabled = true;
    this.reload.hidden = false;
    this.status.textContent = result.error + " 最新の編成を読み直してから編集してください。";
  }

  close() {
    this.#edit = null;
    this.panel.hidden = true;
    this.members.disabled = false;
    this.members.replaceChildren();
  }
}
