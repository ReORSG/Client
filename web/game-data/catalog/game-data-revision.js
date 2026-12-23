import {boundary} from "../../shared/io.js";
import {checkDistributionRevision} from "../../distribution/manifest/distribution-metadata.js";
import {gameDataError} from "./game-data-diagnostics.js";

export async function checkGameDataRevision(activeBuild) {
  const attempt = await boundary(() => checkDistributionRevision(activeBuild));
  const revision = attempt.ok ? attempt.value : attempt;
  if (!revision.ok) return {...revision, userMessage:gameDataError(revision, "GAME_DATA_REVISION_CHECK_FAILED",
    "修正版を確認できませんでした。")};
  return revision;
}
