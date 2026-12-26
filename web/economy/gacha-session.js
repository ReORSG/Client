import {boundary, fail, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {checkOfflineDrawStorage, saveOfflineDraw} from "./offline-economy.js";

export async function quoteCatalogDraw(readCatalog, kind, id, draws) {
  const {core, marker} = readCatalog();
  if (!marker) return fail("検証済みの抽選データがありません。");
  const input = JSON.parse(core.gacha_draw_input(kind, id, "null"));
  if (!input.ok) return input;
  const quote = await boundary(() => checkOfflineDrawStorage(input.value.currency, draws));
  if (!quote.ok) return quote;
  if (marker !== readCatalog().marker)
    return {...fail("抽選データが更新されました。"), code:"GACHA_QUOTE_CHANGED"};
  return ok({capacity:quote.value, revision:marker.revision, kind, id, draws});
}
export async function saveCatalogDraw(readCatalog, readPlayerId, kind, id, draws, quote, current, readRanks) {
  const {core, marker} = readCatalog();
  if (!marker) return fail("検証済みの抽選データがありません。");
  const capacity = JSON.parse(rustCore().gacha_catalog_quote(JSON.stringify([quote, marker.revision, kind, id, draws])));
  if (!capacity.ok) return capacity;
  const input = JSON.parse(core.gacha_draw_input(kind, id, "null"));
  if (!input.ok) return input;
  const verifyTable = () => {
    if (!current()) throw new Error("ガチャの操作画面が変更されました。");
    if (readCatalog().marker !== marker)
      throw Object.assign(new Error("抽選データが更新されました。"), {supportCode:"GACHA_QUOTE_CHANGED"});
  };
  const saved = await boundary(() => saveOfflineDraw({
    currency: input.value.currency,
    draws,
    quote: capacity.value,
    readPlayerId: () => readPlayerId() ?? "0",
    verifyTable,
    prepareDraw: async admission => {
      verifyTable();
      const proposal = JSON.parse(readCatalog().core.gacha_draw(kind, id, draws, admission.seed));
      if (!proposal.ok) throw new Error(proposal.error);
      const ranks = await readRanks(proposal.value.character_ids);
      return {
        ...proposal.value,
        verified_ranks: Object.fromEntries([...ranks].filter(([, rank]) => rank !== undefined)),
        gacha_id: id,
        manifest_sha256: marker.revision,
        game_assets_commit: marker.source.commit_sha,
      };
    },
  }));
  return saved.ok ? saved.value : saved;
}
