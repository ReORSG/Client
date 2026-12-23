import {fail} from "../../../shared/io.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";

export async function stageInitialBuildDictionary({
  id, hash, scope, initialStage, supportedSchemas, onProgress, signal, refreshDictionary = false,
}) {
  const matchesStage = stage => stage?.phase === "staged" && stage.id === id && stage.manifestHash === hash;
  if (!matchesStage(initialStage))
    return {...fail("初回取得のBuildを確認できませんでした。起動用データを再確認してください。"),
      diagnostic:"invalid_initial_stage"};
  const pinned = initialStage.dictionary;
  const release = await checkDictionaryRelease(signal, refreshDictionary ? undefined : pinned, scope);
  signal?.throwIfAborted();
  if (!release.ok) return release;
  if (!supportedSchemas.includes(release.value.manifest.dictionary_schema_version))
    return fail("このClient Buildに対応する素材辞書が公開されていません。");
  if (initialStage.validationFailure?.dictionaryHash === release.value.hash)
    return initialStage.validationFailure.failure;
  if (pinned && pinned.version === release.value.manifest.dictionary_version && pinned.hash !== release.value.hash)
    return {...fail("固定辞書目録が最初に確認した内容と一致しません。"), diagnostic:"dictionary_manifest_conflict"};
  if (!pinned || pinned.hash !== release.value.hash) {
    const dictionary = {version:release.value.manifest.dictionary_version, hash:release.value.hash};
    const saved = await reorsgClientBuildState(current => {
      if (!current.active && matchesStage(current.initialStage) && current.initialStage.dictionary?.hash === pinned?.hash) {
        const {validationFailure, ...stage} = current.initialStage;
        return {...current, initialStage:{...stage, dictionary}};
      }
    });
    if (saved.active || !matchesStage(saved.initialStage) || saved.initialStage.dictionary?.hash !== dictionary.hash)
      return fail("初回取得の辞書世代が変更されました。");
    initialStage = saved.initialStage;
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
