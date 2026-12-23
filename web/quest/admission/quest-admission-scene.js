import {selectedClientBuild} from "../../distribution/build/runtime/client-build-storage.js";
import {reportError} from "../../shared/error-log.js";
import {ok} from "../../shared/io.js";
import {questAdmissionLoading} from "./quest-admission-loading.js";

export function prepareQuestAdmissionScene(runtime, view, sceneAssets, {sceneVersion, questSceneTransition, showError}) {
  const enterQuestScene = (name, stage) => runtime.active?.scene === name ? ok(null)
    : runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, questSceneTransition, stage);
  const questLoadingStatus = document.querySelector("#quest-loading-status");
  const runAdmission = questAdmissionLoading({
    runtime, enterScene:enterQuestScene, authorization:questSceneTransition,
    captureIdentity() {
      const build = selectedClientBuild();
      const dictionary = sceneAssets.dictionaryGenerationId;
      const catalog = runtime.gameAssets.questCatalogRevision;
      return () => selectedClientBuild() === build && sceneAssets.dictionaryGenerationId === dictionary &&
        runtime.gameAssets.questCatalogRevision === catalog;
    },
    captureResources:signal => sceneAssets.trackAdmissionAssets(signal),
    firstFrameTime:loading => view.current?.scene === loading ? view.current.firstDrawAt : undefined,
    setStatus(message) {
      questLoadingStatus.textContent = message;
      questLoadingStatus.hidden = !message;
    },
    reportTimeout:failure => {
      if (failure.timeoutDetail.stage === "loading_scene_preparation") view.setLoading(true, false);
      reportError(failure.code, {component:"quest", operation:"admission", detail:failure.timeoutDetail});
      showError(failure.timeoutDetail, failure.userMessage, failure.code);
    },
  });
  return {enterQuestScene, runAdmission};
}
