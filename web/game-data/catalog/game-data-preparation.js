import {fail} from "../../shared/io.js";

export function createGameDataPreparation(runtime, {
  dataRetry, dataStatus, current, refreshQuestSelection, verifyQuestResume,
  refreshRewardItems, refreshOfflineEconomy, questPartyMessages, showError,
}) {
  let latest = 0;
  return async (redownload, alreadyPrepared, repairKinds) => {
    const request = ++latest;
    const stillCurrent = () => request === latest && current();
    dataRetry.disabled = true;
    try {
      const result = alreadyPrepared ?? await runtime.gameAssets.prepare({
        redownload, repairKinds,
        onProgress(...progress) { if (stillCurrent()) dataStatus.onProgress(...progress); },
      });
      if (!stillCurrent()) return result;
      dataStatus.showDataStatus(result);
      if (result.ok || result.publication) refreshQuestSelection();
      await verifyQuestResume();
      if (stillCurrent() && runtime.gameAssets.hasPublishedCandidate) {
        refreshRewardItems();
        await refreshOfflineEconomy();
      }
      if (!stillCurrent()) return result;
      const party = await runtime.questParty.read();
      if (!stillCurrent()) return result;
      runtime.questPartyState = party;
      if (!party.ok) {
        const {error, code} = party;
        if (Object.hasOwn(questPartyMessages, code)) showError(error, questPartyMessages[code], code, party);
        else showError(error, "保存したクエストの編成を読み込めませんでした。", "QUEST_PARTY_READ_FAILED", party);
      }
      return result;
    } catch (error) {
      const result = fail(error?.message ?? error);
      if (stillCurrent()) dataStatus.showDataStatus(result);
      return result;
    }
    finally {
      if (stillCurrent()) dataStatus.finish();
    }
  };
}
