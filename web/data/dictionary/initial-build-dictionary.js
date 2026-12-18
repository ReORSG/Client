import {fail} from "../../shared/io.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";

export async function stageInitialBuildDictionary({
  id, hash, scope, initialStage, supportedSchemas, onProgress, signal,
}) {
  const matchesStage = stage => stage?.phase === "staged" && stage.id === id && stage.manifestHash === hash;
  if (!matchesStage(initialStage))
    return {...fail("初回取得のBuildを確認できませんでした。起動用データを再確認してください。"),
      diagnostic:"invalid_initial_stage"};
  const release = await checkDictionaryRelease(signal, initialStage.dictionary, scope);
  signal?.throwIfAborted();
  if (!release.ok) return release;
  if (!supportedSchemas.includes(release.value.manifest.dictionary_schema_version))
    return fail("このClient Buildに対応する素材辞書が公開されていません。");
  if (!initialStage.dictionary) {
    const dictionary = {version:release.value.manifest.dictionary_version, hash:release.value.hash};
    const saved = await reorsgClientBuildState(current => {
      if (!current.active && matchesStage(current.initialStage) && !current.initialStage.dictionary)
        return {...current, initialStage:{...current.initialStage, dictionary}};
    });
    if (saved.active || !matchesStage(saved.initialStage) || saved.initialStage.dictionary?.hash !== dictionary.hash)
      return fail("初回取得の辞書世代が変更されました。");
  }
  signal?.throwIfAborted();
  const staged = await stageDictionaryRelease(release.value, {onProgress, signal, initialScope:scope,
    initialGenerationId:initialStage.dictionary?.generation_id});
  if (!staged.ok) return staged;
  if (matchesStage(initialStage)) {
    const generationId = staged.value.generation.generationId;
    const saved = await reorsgClientBuildState(current => {
      const dictionary = current.initialStage?.dictionary;
      if (!current.active && matchesStage(current.initialStage) && dictionary?.hash === staged.value.hash)
        return {...current, initialStage:{...current.initialStage, dictionary:{...dictionary, generation_id:generationId}}};
    });
    if (saved.active || !matchesStage(saved.initialStage) ||
        saved.initialStage.dictionary?.generation_id !== generationId)
      return fail("初回取得の辞書世代が変更されました。");
  }
  return staged;
}
