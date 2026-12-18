import {boundary, fail, ok} from "../../shared/io.js";
import {QUEST_IDLE_ASSET_WRITE_LOCKS, withLocks} from "../../data/storage/offline-store.js";
import {readSettingText} from "../../data/storage/settings-file.js";
import {describeDisplayModel} from "../../graphics/animation-assets.js";

export class DisplayModelSessions {
  #displayModels;
  #modelLoads = new Map();
  #modelFiles = new Map();

  constructor(wasm) {
    this.#displayModels = new wasm.DisplayModelRegistry();
  }

  active() {
    return this.#displayModels.active();
  }

  async load(id, file, assets, {restore = false, expectedHash, expectedSelection, current = () => true} = {}) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return fail("Invalid display model registration ID");
    const attempt = Symbol();
    this.#modelLoads.set(id, attempt);
    try {
      const inspected = await boundary(() => describeDisplayModel(file, assets));
      if (this.#modelLoads.get(id) !== attempt || !current()) return fail("Display model registration was superseded");
      if (!inspected.ok) return inspected;
      const {fingerprint, structureSha256, armatures} = inspected.value;
      if (expectedHash !== undefined && expectedHash !== structureSha256)
        return fail("選択した表示設定と構造モデルのFingerprintが一致しません。");
      const result = await boundary(() => withLocks(QUEST_IDLE_ASSET_WRITE_LOCKS, async () => {
        const [characters, enemies] = await Promise.all([
          readSettingText("character_display_selections.json"),
          readSettingText("enemy_display_selections.json"),
        ]);
        if (this.#modelLoads.get(id) !== attempt || !current()) return fail("Display model registration was superseded");
        const registered = JSON.parse(this.#displayModels.register_session(id,
          JSON.stringify({structure_sha256:structureSha256, armatures}),
          characters ?? '{"schema_version":2,"selections":[]}',
          enemies ?? '{"schema_version":1,"selections":[]}', restore, JSON.stringify(expectedSelection ?? undefined)));
        if (registered.ok) this.#modelFiles.set(id, {file, fingerprint, structureSha256});
        return registered;
      }));
      return result.ok ? result.value : result;
    } finally {
      if (this.#modelLoads.get(id) === attempt) this.#modelLoads.delete(id);
    }
  }
  invalidate(id, expected) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return fail("Invalid display model registration ID");
    const active = this.#modelFiles.get(id);
    if (expected && (!active || active.file !== expected.file || active.fingerprint !== expected.fingerprint ||
        active.structureSha256 !== expected.structureSha256)) return ok(null);
    this.#displayModels.invalidate(id);
    this.#modelLoads.delete(id);
    this.#modelFiles.delete(id);
    return ok(null);
  }
  movementModel(resolved) {
    if (!resolved.ok || !resolved.value) return resolved;
    const {structure_ref, armature_name} = resolved.value;
    const model = this.#modelFiles.get(structure_ref);
    return ok(model ? {...model, structureRef:structure_ref, armatureName:armature_name} : null);
  }
}
