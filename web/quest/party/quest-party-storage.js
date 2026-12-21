import {assetPolicy, boundary, digest, fail, ok, opfsDirectory, writeFile} from "../../shared/io.js";

import {rustCore} from "../../shared/rust-core.js";
import {assetHash, assetMatches} from "../../data/storage/asset-blob.js";

import {ASSET_STORAGE_WRITE_LOCKS, QUEST_PARTY_LOCK, QUEST_RUN_LOCK, deletionPolicy, generation, guardedWrite,
  offlineTransaction, requireBuildWritesAllowed, withLocks} from "../../data/storage/offline-store.js";

const FILE = "quest_party.json";
const PARTY_FILE_PATH = "./settings/" + FILE;
const BACKUP_FILE = "previous.json";
const PARTY_EDIT_LOCKS = [QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS];
const PARTY_EDIT_RECOVERY = {questPartyEditRecovery:true};
const PARTY_EDIT_RECOVERY_REQUIRED = "QUEST_PARTY_EDIT_RECOVERY_REQUIRED";

export function requireSettledQuestPartyEdit(state) {
  if (state?.quest_party_edit_pending != null)
    throw Object.assign(new Error("未完了のクエスト編成保存を復旧してください。"),
      {supportCode:PARTY_EDIT_RECOVERY_REQUIRED});
}

function checkedEditJournal(state, epoch) {
  if (state?.quest_party_edit_pending == null) return null;
  const checked = JSON.parse(rustCore().validate_quest_party_edit_journal(JSON.stringify(state), JSON.stringify(epoch)));
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

async function synchronizePartyEdit(journal) {
  const names = verifySavedPlacementNames(journal.party_payload);
  if (!names.ok) throw new Error(names.error);
  const bytes = new TextEncoder().encode(JSON.stringify(journal.party_payload));
  if (await digest(bytes) !== journal.party_sha256) throw new Error("復旧する編成の照合に失敗しました。");
  await synchronizeInitialQuestParties(journal.party_payload, journal.previous_sha256);
  await offlineTransaction((state, control) => {
    const epoch = deletionPolicy("guard", control, journal.generation);
    if (JSON.stringify(checkedEditJournal(state, epoch)) !== JSON.stringify(journal))
      throw new Error("編成の復旧記録が変更されました。");
    delete state.quest_party_edit_pending;
    return {state};
  }, true, PARTY_EDIT_RECOVERY);
}

export function recoverQuestPartyEdit(signal) {
  const read = () => offlineTransaction((state, control) => ({answer:state?.quest_party_edit_pending == null ? null
    : checkedEditJournal(state, deletionPolicy("guard", control, null))}), false, {initialOwnershipRecovery:true});
  return boundary(async () => {
    if (!await read()) return;
    await withLocks(PARTY_EDIT_LOCKS, async () => {
      const journal = await read();
      if (journal) await synchronizePartyEdit(journal);
    }, {wait:Boolean(signal), signal});
  });
}

// The caller holds the economy and party locks until it clears the journal.
export async function synchronizeInitialQuestParties(payload, previousHash) {
  const saved = await readFile();
  if (!saved.ok) throw saved.exception;
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const hash = await digest(bytes);
  if (saved.value && await assetMatches(saved.value, bytes.byteLength, hash)) return;
  await requireBuildWritesAllowed();
  const directory = await opfsDirectory(["settings"], true);
  if (previousHash !== undefined) {
    const latest = await readFile();
    if (!latest.ok) throw latest.exception;
    if (!latest.value || await assetHash(latest.value) !== previousHash)
      throw new Error("復旧対象と現在の編成が一致しません。保存データは保持されています。");
  }
  await writeFile(directory, FILE, bytes);
  const readback = await readFile();
  if (!readback.ok) throw readback.exception;
  if (!readback.value || !await assetMatches(readback.value, bytes.byteLength, hash))
    throw new Error("初期クエスト編成の保存を確認できません。");
}

const conflict = () => ({...fail("編成の保存状態が変更されています。"), code:"QUEST_PARTY_CONFLICT"});

async function readFile() {
  const opened = await boundary(async () => (await opfsDirectory(["settings"])).getFileHandle(FILE));
  if (!opened.ok && opened.exception?.name === "NotFoundError") return ok(null);
  const result = opened.ok ? await boundary(() => opened.value.getFile()) : opened;
  if (result.ok) return result;
  if (result.exception?.name === "TypeMismatchError")
    return {...fail("保存したクエスト編成の保存先がファイルまたはフォルダーの構成と一致しません。"),
      exception:result.exception, path:PARTY_FILE_PATH, code:"QUEST_PARTY_INVALID", diagnostic:"quest_party_file_path_invalid"};
  return {...result, exception:result.exception, path:PARTY_FILE_PATH, diagnostic:"quest_party_file_unreadable"};
}

async function readText() {
  const file = await readFile();
  return file.ok && file.value !== null ? ok(await file.value.text()) : file;
}

export async function hasSavedQuestParties() {
  const saved = await readFile();
  if (!saved.ok) throw saved.exception;
  return saved.value !== null;
}

export async function readSavedQuestPlacementText() {
  const saved = await readFile();
  if (!saved.ok || saved.value === null) return saved;
  return readPlacementText(saved.value);
}

export function classifySavedPlacementFailure(text, failure) {
  const structure = JSON.parse(rustCore().validate_saved_quest_placement(text));
  return structure.ok ? failure : {...structure, code:"QUEST_PARTY_INVALID", path:PARTY_FILE_PATH,
    diagnostic:"quest_party_collection_invalid"};
}

async function readPlacementText(file) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const path = PARTY_FILE_PATH;
  if (file.size > limit.value)
    return {...fail("保存したクエスト編成がサイズ上限を超えています。"), path,
      code:"QUEST_PARTY_INVALID", diagnostic:"quest_party_collection_too_large"};
  const read = await boundary(() => file.arrayBuffer());
  if (!read.ok) return {...read, exception:read.exception, path, diagnostic:"quest_party_file_unreadable"};
  try {
    return ok(new TextDecoder("utf-8", {fatal:true}).decode(read.value));
  } catch (exception) {
    return {...fail("保存したクエスト編成の UTF-8 が不正です。"), path, exception,
      code:"QUEST_PARTY_INVALID", diagnostic:"invalid_utf8"};
  }
}

// Validators use the currently verified GameAssets; missing masters are never empty equipment.
export class QuestPartyStorage {
  #validate;
  #catalogRevision;
  #validateCollection;
  #validateCollectionChanges;
  #projectPlacement;
  #validatePlacementChanges;
  #preparePlacementAndEquipment;
  #edit = null;
  #replacement = null;
  constructor(validate, catalogRevision = () => null, validateCollection = null, validateCollectionChanges = null,
    projectPlacement = null, validatePlacementChanges = null, preparePlacementAndEquipment = null) {
    this.#validate = validate;
    this.#catalogRevision = catalogRevision;
    this.#validateCollection = validateCollection;
    this.#validateCollectionChanges = validateCollectionChanges;
    this.#projectPlacement = projectPlacement;
    this.#validatePlacementChanges = validatePlacementChanges;
    this.#preparePlacementAndEquipment = preparePlacementAndEquipment;
  }

  async #locked(work, epoch) {
    return guardedWrite(epoch,work,["offline-economy-write",QUEST_PARTY_LOCK,...ASSET_STORAGE_WRITE_LOCKS]);
  }

  async read() {
    if (this.#projectPlacement) return this.readPlacementAvailability();
    const result=await boundary(async()=>this.#locked(()=>this.#read(), await generation()));
    return result.ok?result.value:result;
  }

  async readCollection(partyId) {
    const saved = await readSavedQuestPlacementText();
    if (!saved.ok || saved.value === null) return saved;
    const state = await offlineTransaction(state => ({answer:state}), false, {existingOnly:true});
    return this.#validateCollection(saved.value, state, partyId);
  }

  async readPlacementAvailability() {
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(() => this.#readPlacement(epoch), epoch);
    });
    return result.ok ? result.value : result;
  }

  // The owning sortie request keeps the economy and party leases while this reads the fixed inputs.
  async readPlacementForSortie(expectedGeneration, partyId, expectedRevisions, {assetStorageLocked = false, questId} = {}) {
    if (!this.#projectPlacement || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)
      return conflict();
    if (partyId != null && expectedRevisions == null) return conflict();
    const catalog = this.#catalogRevision();
    const read = async () => {
      if (catalog !== this.#catalogRevision()) return conflict();
      const placement = await this.#readPlacement(expectedGeneration, partyId, expectedRevisions, false, questId);
      return catalog === this.#catalogRevision() ? placement : conflict();
    };
    const projected = await boundary(() => assetStorageLocked ? read() : withLocks(ASSET_STORAGE_WRITE_LOCKS, read));
    return projected.ok ? projected.value : projected;
  }

  async #readPlacement(expectedGeneration, partyId, expectedRevisions, includeEquipment = false, questId) {
    const state = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, expectedGeneration);
      requireSettledQuestPartyEdit(state);
      return {answer:state};
    }, false, {existingOnly:true});
    const saved = await readSavedQuestPlacementText();
    if (!saved.ok || saved.value === null) return saved;
    const projected = await this.#projectPlacement(saved.value, state, partyId, {storageLocked:true, expectedRevisions, questId});
    if (!projected.ok) return classifySavedPlacementFailure(saved.value, projected);
    const names = verifySavedPlacementNames(projected.value?.collection ?? JSON.parse(saved.value));
    if (!names.ok) return names;
    if (includeEquipment) {
      const equipment = Object.fromEntries(Object.entries(state.owned_unit_settings).map(([id, settings]) =>
        [id, settings.quest_arena_ability_ids]));
      return ok({...projected.value, equipment});
    }
    return projected;
  }

  async saveCollection(parties, expectedRevision, replacementToken = null, editToken = null, equipmentEdits = []) {
    if (this.#projectPlacement && this.#validatePlacementChanges && replacementToken === null)
      return this.#savePlacements(parties, expectedRevision, editToken, equipmentEdits);
    if (this.#projectPlacement) return fail("現在の編成形式に対応した編集保存を利用できません。元の編成は保持されます。");
    if (!this.#validateCollectionChanges || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        expectedRevision >= Number.MAX_SAFE_INTEGER) return fail("編成Revisionが不正です。");
    const replacement = this.#replacement;
    if (replacementToken !== null && (replacement?.token !== replacementToken || expectedRevision !== 0))
      return conflict();
    const edit = this.#edit;
    if (editToken !== null && (edit?.token !== editToken || edit.revision !== expectedRevision)) return conflict();
    const catalog = editToken === null ? this.#catalogRevision() : edit.catalog;
    const epoch = editToken !== null ? edit.epoch : replacementToken === null ? await generation() : replacement.epoch;
    const currentEdit = () => catalog === this.#catalogRevision() &&
      (editToken === null || this.#edit === edit) &&
      (replacementToken === null || this.#replacement === replacement && replacement.catalog === catalog);
    return this.#saveLocked(epoch, currentEdit, async () => {
      const previous = await readFile();
      if (!previous.ok) return previous;
      const text = previous.value ? await previous.value.text() : null;
      const state = await offlineTransaction(state => ({answer:state}), false, {existingOnly:true});
      if (replacementToken !== null) {
        if (!previous.value || await digest(await previous.value.arrayBuffer()) !== replacement.hash) return conflict();
      } else if (text !== null) {
        const saved = this.#validateCollection(text, state);
        if (!saved.ok) return saved;
        if (saved.value.collection.revision !== expectedRevision) return conflict();
      } else if (expectedRevision !== 0) return conflict();
      const validate = candidate => this.#validateCollectionChanges(
        replacementToken === null ? text : null, candidate, state);
      const schema = rustCore().quest_party_collection_schema_version();
      const proposed = validate(JSON.stringify({schema_version:schema, revision:expectedRevision + 1, parties}));
      if (!proposed.ok) return proposed;
      const saved = await this.#commit(proposed.value, previous.value, currentEdit, validate);
      if (saved.ok && replacementToken !== null) this.#replacement = null;
      if (saved.ok && editToken !== null && this.#edit === edit) this.#edit = {...edit, revision:saved.value.revision};
      return saved;
    });
  }

  async beginEdit() {
    if (this.#projectPlacement && this.#validatePlacementChanges) return this.#beginPlacementEdit();
    if (this.#projectPlacement) return fail("現在の編成形式に対応した編集画面を利用できません。元の編成は保持されます。");
    if (this.#validateCollection) {
      const token = Symbol();
      const catalog = this.#catalogRevision();
      this.#edit = {token};
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await this.readCollection();
        if (!saved.ok) return saved;
        const collection = saved.value?.collection;
        if (!collection || collection.parties.length !== 8 ||
            collection.parties.some((party, index) => party.party_id !== index + 1))
          return fail("初期化済みの8枠のクエスト編成がありません。");
        if (this.#edit?.token !== token || this.#catalogRevision() !== catalog) return conflict();
        this.#edit = {token, epoch, catalog, revision:collection.revision};
        return ok({token, collection});
      }, epoch);
    }
    const token = Symbol();
    this.#edit = {token};
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await this.#read();
        if (!saved.ok) return saved;
        if (this.#edit?.token !== token) return fail("編成の編集が更新されました。");
        this.#edit = {token, epoch, revision:saved.value?.revision ?? 0, catalog:this.#catalogRevision()};
        return ok({token, party:saved.value});
      }, epoch);
    });
    return result.ok ? result.value : result;
  }

  async #beginPlacementEdit() {
    const token = Symbol();
    const catalog = this.#catalogRevision();
    this.#edit = {token};
    const recovered = await recoverQuestPartyEdit();
    if (!recovered.ok) return {...recovered, kind:"recovery_required", code:PARTY_EDIT_RECOVERY_REQUIRED};
    if (this.#edit?.token !== token || this.#catalogRevision() !== catalog) return conflict();
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await this.#readPlacement(epoch, undefined, undefined, Boolean(this.#preparePlacementAndEquipment));
        if (!saved.ok) return saved;
        if (!saved.value) return fail("初期化済みのクエスト編成がありません。");
        if (this.#edit?.token !== token || this.#catalogRevision() !== catalog) return conflict();
        const {collection, owned_unit_settings_revision, equipment, summary_followers} = saved.value;
        this.#edit = {token, epoch, catalog, revision:collection.revision,
          settingsRevision:owned_unit_settings_revision};
        return ok({token, collection, placementOnly:true, equipment, summary_followers});
      }, epoch);
    });
    return result.ok ? result.value : result;
  }

  async #savePlacements(parties, expectedRevision, token, equipmentEdits) {
    const edit = this.#edit;
    if (!edit || token !== edit.token || expectedRevision !== edit.revision) return conflict();
    if (equipmentEdits.length && !this.#preparePlacementAndEquipment) return fail("装備を保存できません。");
    const currentEdit = () => this.#edit === edit && this.#catalogRevision() === edit.catalog;
    return this.#saveLocked(edit.epoch, currentEdit, async () => {
      const previous = await readFile();
      if (!previous.ok) return previous;
      if (!previous.value) return conflict();
      const text = await readPlacementText(previous.value);
      if (!text.ok) return text;
      const state = await offlineTransaction((state, control) => {
        deletionPolicy("guard", control, edit.epoch);
        if (state?.quest_entry_pending != null || state?.story_defeat_decline_pending != null ||
            state?.quest_party_edit_pending != null)
          throw new Error("未完了のクエスト保存を復旧してください。");
        return {answer:state};
      }, false, {existingOnly:true});
      const current = await boundary(() => JSON.parse(text.value));
      if (current.ok && current.value?.schema_version === rustCore().quest_party_collection_schema_version() &&
          (current.value.revision !== edit.revision || state?.owned_unit_settings_revision !== edit.settingsRevision))
        return conflict();
      const expected = {party_revision:edit.revision, owned_unit_settings_revision:edit.settingsRevision};
      const validate = candidate => this.#validatePlacementChanges(text.value, candidate, state, expected);
      const schema = rustCore().quest_party_collection_schema_version();
      const proposed = validate(JSON.stringify({schema_version:schema, revision:expectedRevision + 1, parties}));
      if (!proposed.ok) return proposed;
      const names = verifySavedPlacementNames(proposed.value);
      if (!names.ok) return names;
      const saved = equipmentEdits.length ? await this.#commitEquipment(proposed.value,
        previous.value, text.value, state, expected, currentEdit, edit.epoch, equipmentEdits)
        : await this.#commit(proposed.value, previous.value, currentEdit, validate);
      if (saved.ok && this.#edit === edit) this.#edit = {...edit, revision:saved.value.revision,
        settingsRevision:saved.settingsRevision ?? edit.settingsRevision};
      else if (saved.kind === "recovery_required" && this.#edit === edit) this.#edit = null;
      return saved;
    }, equipmentEdits.length ? PARTY_EDIT_LOCKS : undefined);
  }

  async #commitEquipment(proposed, previousFile, previous, state, expected, currentEdit, epoch, edits) {
    const prepared = this.#preparePlacementAndEquipment(previous, JSON.stringify(proposed), state, expected, edits);
    if (!prepared.ok) return prepared;
    const {party_payload, economy} = prepared.value;
    const journal = {
      generation:epoch, previous_revision:expected.party_revision,
      owned_unit_settings_revision:economy.owned_unit_settings_revision,
      previous_sha256:await assetHash(previousFile),
      party_sha256:await digest(new TextEncoder().encode(JSON.stringify(party_payload))),
      party_payload,
    };
    if (!currentEdit()) return conflict();
    const committed = await offlineTransaction((current, control) => {
      deletionPolicy("guard", control, epoch);
      if (!currentEdit() || JSON.stringify(current) !== JSON.stringify(state)) return {answer:conflict()};
      const next = {...economy, quest_party_edit_pending:journal};
      return {state:next, answer:ok(checkedEditJournal(next, epoch))};
    }, true);
    if (!committed.ok) return committed;
    const synced = await boundary(() => synchronizePartyEdit(committed.value));
    return synced.ok ? {...ok(party_payload), settingsRevision:journal.owned_unit_settings_revision}
      : {...synced, kind:"recovery_required", code:PARTY_EDIT_RECOVERY_REQUIRED};
  }

  async snapshot() {
    if (this.#validateCollection)
      return {...fail("出撃画面で保存パーティを選択してください。"), code:"QUEST_PARTY_NOT_CONFIGURED"};
    const saved = await this.read();
    if (!saved.ok) return saved;
    if (saved.value === null)
      return {...fail("クエストの編成を保存してから開始してください。"), code:"QUEST_PARTY_NOT_CONFIGURED"};
    const {formation_id, members, revision} = saved.value;
    return ok({party_snapshot: structuredClone({formation_id, members}), party_revision: revision});
  }

  // Admission holds the asset I/O lock. Party writes need it exclusively.
  async checkStartRevision(expected) {
    const saved = await this.#read();
    if (!saved.ok) return saved;
    const revision = this.#validateCollection ? saved.value?.collection.revision : saved.value?.revision;
    return revision !== undefined && revision === expected ? ok(null) : conflict();
  }

  async #read() {
    if (this.#validateCollection) return this.readCollection();
    const saved = await readText();
    if (!saved.ok) return saved;
    if (saved.value === null) return ok(null);
    return this.#validate(saved.value);
  }

  async beginUnsupportedPartyEdit() {
    if (this.#projectPlacement) return fail("現在の編成形式での再編集を利用できません。元の編成は保持されます。");
    const token = Symbol();
    this.#replacement = {token};
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await readFile();
        if (!saved.ok) return saved;
        if (!saved.value) return fail("再編集の対象となる非対応の編成がありません。");
        const previous = this.#validateCollection ? await this.readCollection() : this.#validate(await saved.value.text());
        if (previous.code !== "QUEST_PARTY_SCHEMA_UNSUPPORTED")
          return fail("再編集の対象となる非対応の編成がありません。");
        const hash = await digest(await saved.value.arrayBuffer());
        if (this.#replacement?.token !== token) return fail("編成の再編集が更新されました。");
        this.#replacement = {token, epoch, hash, catalog:this.#catalogRevision()};
        return ok(token);
      }, epoch);
    });
    return result.ok ? result.value : result;
  }

  async saveUnsupportedPartyEdit(edited, token) {
    if (this.#validateCollection) return fail("保存パーティを指定する編成操作が未接続です。");
    const replacement = this.#replacement;
    if (!replacement || token !== replacement.token)
      return Promise.resolve(fail("編成を再編集するには確認し直してください。"));
    const currentEdit = () => this.#replacement === replacement && replacement.catalog === this.#catalogRevision();
    return this.#saveLocked(replacement.epoch, currentEdit, async () => {
      const current = await readFile();
      if (!current.ok) return current;
      if (!current.value || await digest(await current.value.arrayBuffer()) !== replacement.hash)
        return conflict();
      const saved = await this.#validateAndCommit(null, edited, 0, current.value, currentEdit);
      if (saved.ok && this.#replacement === replacement) {
        this.#replacement = null;
        this.#edit = {token, epoch:replacement.epoch, revision:saved.value.revision, catalog:replacement.catalog};
      } else if (saved.kind === "recovery_required" && this.#replacement === replacement) this.#replacement = null;
      return saved;
    });
  }

  async save(edited, token) {
    const edit = this.#edit;
    if (!edit || token !== edit.token)
      return Promise.resolve(fail("編成を読み直してから保存してください。"));
    const currentEdit = () => this.#edit === edit && edit.catalog === this.#catalogRevision();
    return this.#saveLocked(edit.epoch, currentEdit, async () => {
      const revision = JSON.parse(rustCore().quest_party_edit(JSON.stringify([null,null,edit.revision]), true));
      if (!revision.ok) return revision;
      const current = await readFile();
      if (!current.ok) return current;
      let previous = null;
      if (current.value !== null) {
        const checked = this.#validate(await current.value.text());
        if (!checked.ok) return checked;
        previous = checked.value;
      }
      const saved = await this.#validateAndCommit(previous, edited, edit.revision, current.value, currentEdit);
      if (saved.ok && this.#edit === edit) this.#edit = {...edit, revision:saved.value.revision};
      else if (saved.kind === "recovery_required" && this.#edit === edit) this.#edit = null;
      return saved;
    });
  }

  async #saveLocked(epoch, currentEdit, save, locks) {
    const observed = await boundary(generation);
    if (!observed.ok) return observed;
    if (observed.value !== epoch || !currentEdit()) return conflict();
    const work = () => currentEdit() ? save() : conflict();
    const saved = await (locks ? guardedWrite(epoch, work, locks) : this.#locked(work, epoch));
    if (saved.ok || saved.code === "QUEST_PARTY_CONFLICT" || saved.kind === "recovery_required") return saved;
    const current = await boundary(generation);
    return current.ok && current.value !== epoch ? conflict() : saved;
  }

  #validateAndCommit(previous, edited, expectedRevision, backup, currentEdit) {
    if (!currentEdit()) return conflict();
    const proposed = JSON.parse(rustCore().quest_party_edit(JSON.stringify([previous,edited,expectedRevision]), false));
    if (!proposed.ok) return proposed;
    const checked = this.#validate(JSON.stringify(proposed.value));
    return checked.ok ? this.#commit(checked.value, backup, currentEdit) : checked;
  }

  async #commit(candidate, previous, currentEdit, validate = this.#validate) {
    const text = JSON.stringify(candidate);
    const temp = await opfsDirectory(["cache", "temp", "quest_party"], true);
    let rollback = null;
    if (previous !== null) {
      const previousHash = await assetHash(previous);
      await writeFile(temp, BACKUP_FILE, previous);
      const handle = await temp.getFileHandle(BACKUP_FILE);
      if (!await assetMatches(await handle.getFile(), previous.size, previousHash))
        return fail("更新前の編成の退避内容を確認できません。元の編成は保持されています。");
      rollback = {handle, size:previous.size, hash:previousHash};
    }
    await writeFile(temp, "pending.json", text);
    const staged = await (await (await temp.getFileHandle("pending.json")).getFile()).text();
    if (!currentEdit()) return conflict();
    const checked = validate(staged);
    if (!checked.ok || staged !== text) return fail("編成の保存検証に失敗しました。");
    const settings = await opfsDirectory(["settings"], true);
    if (!currentEdit()) return conflict();
    // createWritable publishes on successful close; the previous committed file survives an aborted write.
    const written = await boundary(() => writeFile(settings, FILE, staged, () => {
      if (!currentEdit()) {
        const changed = conflict();
        throw Object.assign(new Error(changed.error), {supportCode:changed.code});
      }
    }));
    if (!written.ok) {
      if (written.exception?.ioStopUnconfirmed)
        return Object.assign(written, {kind:"recovery_required"});
      if (previous !== null) return written;
      const removed = await boundary(async () => {
        const current = await readFile();
        if (!current.ok || current.value?.size > 0)
          throw new Error("初回の編成保存が確定していないことを確認できませんでした。");
        // Opening a new OPFS file can leave an empty entry even if the write was aborted.
        if (current.value) await this.#restorePrevious(settings, null);
      });
      return removed.ok ? written : {...fail("編成の読戻し確認が必要です。"), kind:"recovery_required",
        exception:removed.exception};
    }
    const readback = await boundary(readText);
    const saved = readback.ok ? readback.value : readback;
    if (!saved.ok || saved.value !== staged || !currentEdit()) {
      const restored = await boundary(() => this.#restorePrevious(settings, rollback));
      if (!restored.ok) return {...fail("編成の読戻し確認が必要です。"), kind:"recovery_required",
        exception:restored.exception};
      return currentEdit() ? fail("編成の読戻しに失敗したため、前回の保存内容に戻しました。") : conflict();
    }
    const verified = validate(saved.value);
    return verified.ok ? ok(structuredClone(verified.value)) : verified;
  }

  async #restorePrevious(settings, rollback) {
    if (rollback === null) {
      await settings.removeEntry(FILE);
      const restored = await readFile();
      if (restored.ok && restored.value === null) return;
    } else {
      const backup = await rollback.handle.getFile();
      if (!await assetMatches(backup, rollback.size, rollback.hash))
        throw new Error("更新前の編成の退避内容が変更されています。");
      await writeFile(settings, FILE, backup);
      const restored = await readFile();
      if (restored.ok && restored.value &&
          await assetMatches(restored.value, rollback.size, rollback.hash)) return;
    }
    throw new Error("前回の編成が復元されたことを確認できませんでした。");
  }
}

const MAX_PARTY_NAME_SCALARS = 8;

// The Rust reader has already checked the saved collection's structure and field types.
export function verifySavedPlacementNames(collection) {
  if (collection.parties.some(party => !validPartyName(party.party_name)))
    return {...fail("保存済みの編成名に使用できない文字が含まれています。元の編成は保持されます。"),
      code:"QUEST_PARTY_INVALID"};
  return ok(null);
}

export function validPartyName(name) {
  const characters = [...name];
  return characters.length <= MAX_PARTY_NAME_SCALARS && characters.every(character =>
    /^[\x20-\x7e\n\u3000]$/.test(character) ||
    (/^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(character) &&
      !/[\p{Emoji}\u200d\ufe0e\ufe0f\u20e3]/u.test(character)));
}
