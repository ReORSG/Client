import {opfsDirectory} from "../../../shared/io.js";
import {checkedDictionaryReplacement} from "./dictionary-activation.js";
import {policy} from "../runtime/dictionary-policy.js";
import {readActiveRecord} from "./dictionary-pointer.js";

export async function planStaticDictionaryReplacement(generation, source, entries, {
  release, activeDictionary,
} = {}) {
  const previous = activeDictionary ?? await readActiveRecord(await opfsDirectory(["assets", "dict"]));
  if (!previous) throw new Error("使用中の素材辞書が見つかりません。");
  const {record:next} = await checkedDictionaryReplacement(generation, {
    commitSha:source.commit_sha, releaseTag:source.release_tag, release,
  }, previous);
  if (!release && !policy("dictionaryMatchesManifest", next, entries))
    throw new Error("修正版の素材辞書が目録と一致しません。");
  return {previous, next, obsolete:[]};
}
