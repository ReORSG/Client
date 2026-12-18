import {guardedWrite, QUEST_IDLE_ASSET_WRITE_LOCKS} from "../../data/storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../../data/storage/settings-file.js";

export function updateDisplaySelection({file, temporary, empty, validate}, generation, change, current = () => true) {
  return guardedWrite(generation, async () => {
    const saved = await readSettingText(file) ?? empty;
    if (!current()) throw new Error("表示設定の画面が変わりました。");
    const result = change(saved);
    if (!result.ok) throw new Error(result.error);
    await writeValidatedSetting(file, temporary, JSON.stringify(result.value), validate, current);
    return result;
  }, QUEST_IDLE_ASSET_WRITE_LOCKS);
}
