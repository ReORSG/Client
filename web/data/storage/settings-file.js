import {opfsDirectory, readDirectoryFile, writeFile} from "../../shared/io.js";

export async function readSettingText(name) {
  try {
    const directory = await opfsDirectory(["settings"]);
    return await (await readDirectoryFile(directory, name)).text();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function writeValidatedSetting(name, temporary, text, validate, current = () => true) {
  const directory = await opfsDirectory(["settings"], true);
  await writeFile(directory, temporary, text);
  const saved = await (await readDirectoryFile(directory, temporary)).text();
  validate(saved);
  if (saved !== text) throw new Error("設定の読戻しが一致しません。");
  await directory.removeEntry(temporary);
  const ensureCurrent = () => {
    if (!current()) throw new Error("表示設定の画面が変わりました。");
  };
  ensureCurrent();
  await writeFile(directory, name, saved, ensureCurrent);
}
