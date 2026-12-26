import {boundary, fail, ok} from "../../shared/io.js";
import {decodeScene} from "./scene-schema.js";

export function installSceneRetry(view, {runtime, distribution, sceneVersion, sceneAssets, wasm, current, showError, showSceneError, clearAssetImport = () => {}}) {
  const sceneRetry = document.querySelector("#scene-retry");
  const notice = document.querySelector("#scene-repair-status");
  const requests = new Map();
  let sceneRequest = 0;
  const isCurrent = request => current() && request === sceneRequest;
  const resetRepair = () => {
    sceneRetry.hidden = notice.hidden = true;
    sceneRetry.onclick = null;
    clearAssetImport();
  };
  resetRepair();
  const onCommit = view.onCommit;
  view.onCommit = name => {
    requests.clear();
    resetRepair();
    onCommit(name);
  };
  function offerRepair(result, request, state) {
    const name = result.retryScene;
    const repairCurrent = () => isCurrent(request) && view.current === state;
    if (repairCurrent() && name && result.code !== "ASSET_LOCAL_MISSING" &&
        result.exception?.supportCode !== "ASSET_LOCAL_MISSING" &&
        distribution.files.some(entry => (entry.required_for === "scene" || entry.kind === "scene_json") &&
          entry.path === distribution.sceneIndex.scenes.find(scene => scene.scene_name === name)?.path.slice(2))) {
      sceneRetry.hidden = false;
      sceneRetry.onclick = async () => {
        if (!repairCurrent() || sceneRetry.disabled) return;
        sceneRetry.disabled = true;
        try {
          const repaired = await distribution.repairScene(name, (bytes, scene) =>
            decodeScene(wasm, bytes, scene, {fatal: true}));
          if (!repairCurrent()) return;
          if (!repaired.ok) {
            if (repaired.kind === "invalid_published_data") {
              sceneRetry.hidden = true;
              showSceneError(repaired.error, "PUBLISHED_SCENE_INVALID", repaired);
            } else {
              showError(repaired.error,
                "画面のデータを再取得できませんでした。", "SCENE_DOWNLOAD_FAILED", repaired);
            }
            return;
          }
          resetRepair();
          document.querySelector("#error").hidden = true;
          notice.textContent = "画面データを再取得しました。元の操作をもう一度行ってください。";
          notice.hidden = false;
        } catch (error) {
          if (repairCurrent())
            showError(error, "画面の再読み込みを完了できませんでした。", "SCENE_RETRY_FAILED");
        } finally {
          sceneRetry.disabled = false;
        }
      };
    }
  }
  const prepareSceneDictionaries = () => sceneAssets.dictionaryGenerationId === null
    ? boundary(() => sceneAssets.prepareDictionaries()) : ok(null);
  async function activate(reference, activationId, state, playEffect) {
    if (!current() || view.current !== state) return ok(null);
    if (runtime.questBattle?.stoppingWaveInput) return fail("Wave の終了処理中です。");
    const request = ++sceneRequest;
    resetRepair();
    const available = await prepareSceneDictionaries();
    if (!isCurrent(request) || view.current !== state) return ok(null);
    if (!available.ok) return {...available, path:available.exception?.assetPath,
      code:available.code ?? "ASSET_DICTIONARY_UNAVAILABLE",
      dictionaryRepair:state?.scene?.scene === "title"};
    const attempted = await boundary(() => runtime.activate(reference, {
      activationId, version: sceneVersion, generation: sceneAssets.dictionaryGenerationId,
    }, playEffect));
    if (!isCurrent(request)) return ok(null);
    const result = attempted.ok ? attempted.value : attempted;
    offerRepair(result, request, state);
    return result;
  }
  view.activate = (reference, activationId, playEffect) => {
    if (!current()) return Promise.resolve(ok(null));
    const state = view.current;
    const previous = requests.get(activationId);
    if (previous)
      return previous.reference === reference && previous.state === state
        ? previous.result : Promise.resolve(fail("Sceneの操作が失効しました。"));
    const result = Promise.resolve().then(() => activate(reference, activationId, state, playEffect));
    requests.set(activationId, {reference, state, result});
    return result;
  };
  return async action => {
    if (!current()) return fail("Scene操作が更新されました。");
    const request = ++sceneRequest;
    const state = view.current;
    resetRepair();
    const result = await action();
    offerRepair(result, request, state);
    return result;
  };
}
