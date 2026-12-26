import {boundary, fail} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {validPartyName} from "./quest-party-storage.js";
import {portraitRect} from "../../graphics/scene-geometry.js";

const NO_DRAFT_ABILITIES = [0, 0];
const CARD_THUMBNAIL_SIZE = 40;
const ABILITY_FILTERS = [
  ["category:stats", "能力UP／DOWN系"],
  ["category:attack", "攻撃系"],
  ["category:defense", "防御／反射系"],
  ["category:ailments", "異常攻撃系"],
  ["category:other", "その他"],
  ["attribute:0", "斬"],
  ["attribute:1", "突"],
  ["attribute:2", "打"],
  ["attribute:3", "遠"],
];

function prependCard(target, image) {
  const canvas = target.ownerDocument.createElement("canvas");
  const frame = target.ownerDocument.createElement("span");
  frame.className = "owned-unit-thumbnail-frame";
  canvas.width = canvas.height = CARD_THUMBNAIL_SIZE;
  canvas.className = "owned-unit-thumbnail";
  canvas.setAttribute("aria-hidden", "true");
  const context = canvas.getContext("2d");
  const rectangle = portraitRect(image, CARD_THUMBNAIL_SIZE);
  if (!context || !rectangle.ok) return;
  context.drawImage(image, ...rectangle.value);
  frame.append(canvas);
  target.prepend(frame);
}

function abilitiesFor(edit, member) {
  return edit.placementOnly ? edit.equipmentEdits.get(member.owned_instance_id) ??
    edit.equipment?.[member.owned_instance_id] ?? NO_DRAFT_ABILITIES : member.ability_ids;
}

function draftIdentity({formation_id, members, party_name}) {
  return JSON.stringify([formation_id, party_name, members.map(member =>
    [member.owned_instance_id, member.character_id, member.position_no, member.ability_ids])]);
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
  #cardObserver = null;

  constructor(panel, storage, sources, onSaved, catalogRevision = () => null, recoveryReadOnly = () => false,
    summarize, readCard, refreshScene = () => {}) {
    this.panel = panel;
    this.storage = storage;
    this.sources = sources;
    this.onSaved = onSaved;
    this.catalogRevision = catalogRevision;
    this.recoveryReadOnly = recoveryReadOnly;
    this.summarize = summarize;
    this.readCard = readCard;
    this.refreshScene = refreshScene;
    this.summary = panel.querySelector("[data-party-summary]");
    this.slot = panel.querySelector("[data-party-slot]");
    this.name = panel.querySelector("[data-party-name]");
    this.formation = panel.querySelector("select");
    this.formationPicker = panel.querySelector("[data-party-formation-picker]");
    this.picker = panel.querySelector("[data-party-picker]");
    this.pickerOptions = panel.querySelector("[data-party-picker-options]");
    this.picker.onclose = () => { if (!this.picker.open) this.#stopCardReads(); };
    this.formationPicker.onclick = () => this.#openFormations();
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
      edit.equipmentEdits.clear();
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
    this.slot.onchange = () => {
      const edit = this.#edit;
      if (!edit?.collection) return;
      if (edit.saving || edit.conflict || (draftIdentity(edit.draft) !== draftIdentity(edit.original) && !this.requestClose().ok)) {
        this.slot.value = String(edit.draft.party_id);
        return;
      }
      this.#selectParty(edit.collection.parties.find(party => party.party_id === Number(this.slot.value)));
    };
    this.name.oninput = () => {
      const edit = this.#edit;
      if (!edit?.collection || edit.saving || edit.conflict) return;
      edit.draft = {...edit.draft, party_name:this.name.value};
      edit.dirty = edit.equipmentEdits.size > 0 || draftIdentity(edit.draft) !== draftIdentity(edit.original);
      this.#renderRows();
    };
  }

  get editing() { return this.#edit !== null; }
  get displayedFormationName() {
    const edit = this.#edit;
    return edit?.formations?.find(item => item.formation_id === edit.draft?.formation_id)?.name ?? null;
  }
  get displayedPartyName() {
    const draft = this.#edit?.draft;
    if (!draft?.party_id) return null;
    const name = typeof draft.party_name === "string" && validPartyName(draft.party_name)
      ? draft.party_name : this.#edit.original?.party_name;
    return name || `パーティ${draft.party_id}`;
  }
  switchParty(delta) {
    const edit = this.#edit;
    if (!edit?.collection || edit.saving || edit.conflict) return;
    const ids = edit.collection.parties.map(party => party.party_id);
    const next = JSON.parse(rustCore().cycle_quest_party(JSON.stringify(ids), edit.draft.party_id, delta));
    if (!next.ok || next.value === null) return;
    this.slot.value = String(next.value);
    this.slot.onchange();
  }
  removeSelectedMember() {
    const edit = this.#edit;
    if (!edit?.draft || edit.selectedPosition === undefined) return;
    this.#apply({type:"remove", position:edit.selectedPosition});
  }

  discardUnconfirmed() {
    if (this.picker.open) this.picker.close();
    const edit = this.#edit;
    if (!edit?.collection || edit.saving) return;
    edit.draft = {...edit.draft, party_name:edit.original.party_name};
    edit.dirty = edit.equipmentEdits.size > 0 || draftIdentity(edit.draft) !== draftIdentity(edit.original);
    this.discard.hidden = !edit.dirty;
    if (edit.conflict) this.name.value = edit.original.party_name;
    else this.#renderRows();
  }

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
    this.formationPicker.hidden = true;
    if (this.formation.parentElement) this.formation.parentElement.hidden = false;
    this.slot.hidden = this.name.hidden = true;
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
      if (opened.kind === "recovery_required" || opened.code === "QUEST_PARTY_EDIT_RECOVERY_REQUIRED")
        this.#showConflict(opened);
      return opened;
    }
    Object.assign(edit, catalog.value, {replace, token:replace ? opened.value : opened.value.token});
    edit.placementOnly = opened.value.placementOnly === true;
    edit.equipment = opened.value.equipment;
    edit.summaryFollowers = opened.value.summary_followers;
    edit.equipmentEdits = new Map();
    if (opened.value.collection) {
      edit.collection = opened.value.collection;
      options(this.slot, edit.collection.parties.map(party => [
        party.party_id, party.party_name || `パーティ${party.party_id}`,
      ]), edit.collection.parties[0].party_id, {value:"",label:"パーティを選択"});
      this.slot.hidden = this.name.hidden = false;
      this.formationPicker.hidden = false;
      this.formation.parentElement.hidden = true;
      this.#selectParty(edit.collection.parties[0]);
      return opened;
    }
    const party = replace ? null : opened.value.party;
    edit.draft = {formation_id:party?.formation_id ?? null, members:party?.members ?? []};
    edit.original = edit.draft;
    options(this.formation, edit.formations.map(item => [item.formation_id, item.name]),
      party?.formation_id, {value:"",label:"陣形を選択"});
    this.formation.disabled = false;
    this.#renderRows();
    return opened;
  }

  #selectParty(party) {
    if (!party) {
      this.slot.value = String(this.#edit.draft.party_id);
      return;
    }
    this.#edit.draft = {...party};
    this.#edit.selectedPosition = undefined;
    this.#edit.original = this.#edit.draft;
    options(this.formation, this.#edit.formations.map(item => [item.formation_id, item.name]),
      party.formation_id, {value:"",label:"陣形を選択"});
    this.formation.disabled = false;
    this.#renderRows();
  }

  #stopCardReads() {
    this.#cardObserver?.disconnect();
    this.#cardObserver = null;
  }

  #pick(choices, apply, characterCards = false, filterOptions) {
    const edit = this.#edit;
    if (!edit?.collection || edit.saving || edit.conflict || this.picker.open) return;
    this.#stopCardReads();
    this.pickerOptions.classList?.toggle("party-character-cards", characterCards);
    const cards = new Map();
    const nodes = choices.map(({id, title, detail, characterId, awakenings, disabled}) => {
      const button = this.pickerOptions.ownerDocument.createElement("button");
      button.type = "button";
      button.textContent = detail ? `${title} — ${detail}` : title;
      button.disabled = Boolean(disabled);
      if (characterId !== undefined) cards.set(button, [characterId, awakenings]);
      button.onclick = () => {
        this.#stopCardReads();
        this.picker.close();
        if (this.#edit === edit) apply(id);
      };
      return button;
    });
    if (filterOptions) {
      const filter = this.pickerOptions.ownerDocument.createElement("select");
      filter.setAttribute("aria-label", "Abilityの絞り込み");
      options(filter, filterOptions, "", {value:"", label:"全属性"});
      filter.onchange = () => {
        const scrollTop = this.picker.scrollTop;
        this.pickerOptions.replaceChildren(filter, ...nodes.filter((_, index) =>
          !filter.value || !choices[index].filters || choices[index].filters.includes(filter.value)));
        this.picker.scrollTop = scrollTop;
        filter.focus({preventScroll:true});
      };
      this.pickerOptions.replaceChildren(filter, ...nodes);
    } else {
      this.pickerOptions.replaceChildren(...nodes);
    }
    this.picker.scrollTop = 0;
    this.picker.showModal();
    if (!this.readCard || !cards.size || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) continue;
        const card = cards.get(target);
        observer.unobserve(target);
        void boundary(() => this.readCard(...card)).then(result => {
          if (!result.ok || !result.value) return;
          const image = result.value;
          try {
            if (this.#cardObserver !== observer || this.#edit !== edit || !this.picker.open ||
                !target.isConnected || edit.revision !== this.catalogRevision()) return;
            prependCard(target, image);
          } finally {
            image.close?.();
          }
        }).catch(error => {
          if (this.#cardObserver === observer && this.#edit === edit)
            this.status.textContent = error.message;
        });
      }
    }, {root:this.picker});
    this.#cardObserver = observer;
    for (const button of cards.keys()) observer.observe(button);
  }

  #openFormations() {
    const stats = {Attack:"攻撃", Defense:"防御", Speed:"速度", SkillRate:"Skill 発動率", SkillPower:"Skill 威力"};
    const formations = this.#edit?.formations ?? [];
    this.#pick(formations.map(formation => ({
      id:formation.formation_id, title:formation.name,
      detail:formation.positions.map(position => {
        const effect = formation.position_effects?.[position];
        const items = effect?.items.map(({stat, up, level}) => `${stats[stat]} ${up ? "+" : "−"} Lv ${level}`) ?? [];
        return `位置 ${position} ${items.join("、")}`.trim();
      }).join(" ／ "),
    })), id => this.#apply({type:"formation", id}));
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
    const {formation_id, members} = edit.draft;
    // The shared draft editor uses a fixed two-slot shape for legacy edits.
    const draftMembers = edit.placementOnly ? members.map(member => ({...member, ability_ids:abilitiesFor(edit, member)})) : members;
    const result = JSON.parse(rustCore().quest_party_members_edit(
      JSON.stringify([{formation_id, members:draftMembers}, action, formation?.positions ?? []])));
    if (result.ok) {
      const edited = result.value;
      if (action.type === "formation") {
        const selected = members.findIndex(member => member.position_no === edit.selectedPosition);
        edit.selectedPosition = selected < 0 ? undefined : edited.members[selected].position_no;
      }
      if (edit.placementOnly && action.type === "equip") {
        const member = edited.members.find(unit => unit.position_no === action.position);
        const original = edit.equipment[member.owned_instance_id];
        if (member.ability_ids.every((id, slot) => id === original[slot]))
          edit.equipmentEdits.delete(member.owned_instance_id);
        else edit.equipmentEdits.set(member.owned_instance_id, member.ability_ids);
      }
      const placements = edit.placementOnly ? edited.members.map(({owned_instance_id, character_id, position_no}) =>
        ({owned_instance_id, character_id, position_no})) : edited.members;
      edit.draft = {...edit.draft, formation_id:edited.formation_id, members:placements};
      edit.dirty = edit.equipmentEdits.size > 0 || draftIdentity(edit.draft) !== draftIdentity(edit.original);
    }
    this.status.textContent = result.ok ? "" : result.error;
    if (result.code === "QUEST_PARTY_LAST_MEMBER") window.alert(result.error);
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
      row.addEventListener("click", () => { if (this.#edit) this.#edit.selectedPosition = positionNo; });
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
        if (this.#edit.collection && this.readCard) {
          const pick = document.createElement("button");
          pick.type = "button";
          pick.textContent = member ? "キャラクターを置換" : "キャラクターを追加";
          pick.onclick = () => this.#pick([
            {id:null,title:"解除",disabled:!member},
            ...characters.map(character => ({id:character, title:character.label ?? `Character ID ${character.character_id}`,
              characterId:character.character_id, awakenings:character.limit_break})),
          ], chosen => chosen === null ? this.#apply({type:"remove", position:positionNo}) :
            this.#apply({type:"add", position:positionNo, character:chosen.character_id, instance:chosen.owned_instance_id}), true);
          row.append(pick);
        } else {
          const character = field(member ? "キャラクターを置換" : "キャラクターを追加");
          options(character, characters.map(item => [item.owned_instance_id ?? item.character_id, item.label]), null,
            {value:"",label:"配置なし"});
          character.onchange = () => {
            const chosen = characters.find(item =>
              (item.owned_instance_id ?? item.character_id) === Number(character.value));
            if (chosen) this.#apply({type:"add", position:positionNo, character:chosen.character_id,
              instance:chosen.owned_instance_id});
          };
        }
      }
      if (!member) return row;
      const actor = characters.find(item => item.character_id === member.character_id &&
        item.owned_instance_id === member.owned_instance_id);
      const name = document.createElement("span");
      name.textContent = actor?.label ?? `Character ID ${member.character_id}`;
      row.append(name);
      if (this.readCard && actor?.limit_break !== undefined) {
        const edit = this.#edit;
        void boundary(() => this.readCard(actor.character_id, actor.limit_break)).then(result => {
          if (!result.ok || !result.value) return;
          try {
            if (this.#edit === edit && name.isConnected && edit.revision === this.catalogRevision())
              prependCard(name, result.value);
          } finally {
            result.value.close?.();
          }
        });
      }
      const canEditEquipment = !this.#edit.placementOnly || this.#edit.equipment?.[member.owned_instance_id] !== undefined;
      const equipped = abilitiesFor(this.#edit, member);
      if (available && canEditEquipment) equipped.forEach((ability, slot) => {
        const other = abilities.find(item => item.ability_id === equipped[1 - slot]);
        const compatible = abilities.filter(item => actor && item.ability_id !== 0 &&
          item.ability_id !== other?.ability_id && (!other?.effect_group || item.effect_group !== other.effect_group) &&
          item.allowed_attributes.includes(actor.attribute));
        const equip = id => this.#apply({type:"equip", position:positionNo, slot, ability:id});
        if (this.#edit.collection) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = abilities.find(item => item.ability_id === ability)?.name ?? "未装備";
          button.setAttribute("aria-label", `Ability ${slot + 1} ${button.textContent}`);
          button.onclick = () => this.#pick([{id:0,title:"解除"}, ...compatible.map(item => ({
            id:item.ability_id, title:item.name, detail:item.description,
            filters:[`category:${item.display_category}`, ...item.allowed_attributes.map(attribute => `attribute:${attribute}`)],
          }))], equip, false, ABILITY_FILTERS);
          row.append(button);
        } else {
          const select = field(`Ability ${slot + 1}`);
          options(select, compatible.map(item => [
            item.ability_id, item.description ? `${item.name} — ${item.description}` : item.name,
          ]), ability, {value:0,label:"未装備"});
          select.onchange = () => equip(Number(select.value));
        }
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
    const formation = formations.find(item => item.formation_id === draft.formation_id);
    this.formationPicker.textContent = formation ? `陣形 ${formation.name}` : "陣形を選択";
    if (this.summarize) {
      const projected = draft.members.map(member => ({character_id:member.character_id,
        position_no:member.position_no, ability_ids:abilitiesFor(this.#edit, member),
        follower_character_ids:this.#edit.placementOnly ? this.#edit.summaryFollowers?.[member.owned_instance_id]
          : member.follower_character_ids}));
      const summary = this.#edit.placementOnly && projected.some(member => member.follower_character_ids === undefined)
        ? fail("従者設定を確認できないため、編成能力値を算出できません。") : this.summarize(projected);
      this.summary.textContent = summary.ok
        ? `Rank ${summary.value.rank ?? "—"}・BP ${summary.value.bp}・HP ${summary.value.hp}・攻撃 ${summary.value.attack}・防御 ${summary.value.defense}`
        : summary.error;
    }
    const nameInvalid = this.#edit.collection && !validPartyName(draft.party_name);
    if (this.#edit.collection) this.name.value = draft.party_name;
    this.name.setCustomValidity?.(nameInvalid ? "パーティ名に使えない文字があるか、8文字を超えています。" : "");
    this.save.disabled = !draft.members.length || invalid.length > 0 || Boolean(nameInvalid);
    this.refreshScene();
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
    const equipment = [...edit.equipmentEdits].map(([owned_instance_id, quest_arena_ability_ids]) =>
      ({owned_instance_id, quest_arena_ability_ids}));
    const result = await boundary(() => edit.collection
      ? this.storage.saveCollection(edit.collection.parties.map(party =>
        party.party_id === snapshot.party_id ? snapshot : party), edit.collection.revision, null, edit.token, equipment)
      : edit.replace
      ? this.storage.saveUnsupportedPartyEdit(snapshot, edit.token)
      : this.storage.save(snapshot, edit.token));
    const saved = result.ok ? result.value : result;
    if (saved.ok) this.onSaved(saved);
    if (this.#edit !== edit) return saved;
    edit.saving = false;
    if (saved.ok) {
      if (edit.collection) {
        edit.collection = saved.value;
        const option = this.slot.selectedOptions[0];
        if (option) option.textContent = snapshot.party_name || `パーティ${snapshot.party_id}`;
      }
      edit.replace = false;
      edit.original = snapshot;
      for (const {owned_instance_id, quest_arena_ability_ids} of equipment)
        edit.equipment[owned_instance_id] = quest_arena_ability_ids;
      edit.equipmentEdits.clear();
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
    this.status.textContent = result.code === "QUEST_PARTY_EDIT_RECOVERY_REQUIRED"
      ? result.error + " 編成の読み直しで保存の復旧を再試行できます。"
      : result.error + " 最新の編成を読み直してから編集してください。";
  }

  close() {
    this.#stopCardReads();
    if (this.picker.open) this.picker.close();
    this.#edit = null;
    this.panel.hidden = true;
    this.members.disabled = false;
    this.members.replaceChildren();
  }
}
