import {fail} from "../../shared/io.js";

const transferMismatches = new Set(["size_mismatch", "hash_mismatch", "size_or_hash_mismatch", "raw_manifest_hash_mismatch"]);

export function corruptData(type, path, diagnostic) {
  const dataName = type === "quest" ? "クエストデータ" : "ゲームデータ";
  const error = transferMismatches.has(diagnostic)
    ? "取得・保存したデータが配布時の検証情報と一致しません。対象データを再ダウンロードしてください。"
    : `${dataName}が破損しています。データを再ダウンロードしてください。`;
  return {...fail(error), kind: "corrupt", dataType: type, path, diagnostic};
}

export function missingData(type, path, diagnostic) {
  return {...fail("必要な配布ファイルが見つかりません。"), kind: "missing", dataType: type, path, diagnostic};
}

export function invalidPublishedData(type, path, diagnostic) {
  return {...fail("配布元データに不正があります。同じ配布データを再ダウンロードしても解消しません。配布元の修正が必要です。"),
    kind: "invalid_published_data", code: "PUBLISHED_DATA_INVALID", dataType: type, path, diagnostic};
}
