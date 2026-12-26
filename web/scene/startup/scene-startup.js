import {AudioSystem} from "../../audio/audio-system.js";
import {verifyTrialAudio} from "../../audio/trial-audio.js";
import {audioErrorMessages, sceneDataMessages, writerStopMessage} from "../../game-data/catalog/game-data-diagnostics.js";
import {WebGLRenderer} from "../../graphics/webgl-renderer.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {userError} from "../../shared/user-error.js";
import {onlineFormationEntryMessages} from "../runtime/gameplay-entry.js";
import {SceneAssets} from "../assets/scene-assets.js";
import {SceneRuntime} from "../runtime/scene-runtime.js";
import {SceneView} from "../rendering/scene-view.js";
import {installTransitionLoading} from "./transition-loading.js";

const TRIAL_MAX_DEVICE_PIXEL_RATIO = 1;

export async function prepareSceneRuntime(wasm, distribution, {
  onAudio, onView, onMissingAsset = () => {}, createAssets = options => new SceneAssets(options), trial = false, core, signal,
  onStorageWait, closeStorageWait,
}) {
  const showError = (detail, text = "画面を表示できませんでした。", code = "SCENE_DISPLAY_FAILED", failure) => {
    const error = document.querySelector("#error");
    const missing = code === "ASSET_LOCAL_MISSING" || failure?.exception?.supportCode === "ASSET_LOCAL_MISSING";
    onMissingAsset(missing ? failure?.path ?? failure?.exception?.assetPath ?? detail?.path ?? null : undefined);
    const message = missing
      ? "ゲーム素材を追加すると続けられます。" + sceneDataMessages.ASSET_LOCAL_MISSING
      : text;
    error.textContent = userError(code, message, detail, {
      record:failure?.record ?? (Object.hasOwn(audioErrorMessages, code) || code === "STORAGE_BUSY" || code === "SCENE_TRANSITION_TIMEOUT" || failure?.reason === "writer_stop_unconfirmed" ? true : undefined),
      component:"scene", operation:"display", exception:failure?.exception, occurrence:failure?.exception,
      detail:failure ? {...failure.logContext, error:detail, path:failure.path,
        storage_lock:failure.logContext?.storage_lock ?? failure.exception?.storageLock,
        diagnostic:failure.diagnostic ?? failure.reason ?? failure.logContext?.diagnostic ?? (Object.hasOwn(audioErrorMessages, code) ? code : undefined),
        scene:failure.scene ?? failure.retryScene ?? failure.logContext?.scene,
        reference:failure.reference, http_status:failure.httpStatus ?? failure.logContext?.http_status} :
        Object.hasOwn(audioErrorMessages, code) ? {diagnostic:code} : detail,
    });
    error.hidden = false;
    if (code === "STORAGE_BUSY" || failure?.code === "STORAGE_BUSY" || failure?.exception?.supportCode === "STORAGE_BUSY" ||
        failure?.reason === "writer_stop_unconfirmed" || failure?.exception?.reason === "writer_stop_unconfirmed")
      onStorageWait?.({...failure, exception:failure?.exception, code});
  };
  const sceneErrors = {
    ...sceneDataMessages,
    SCENE_ACTION_FAILED: "画面の操作を完了できませんでした。",
    SCENE_ASSET_LOAD_FAILED: "画面の画像を読み込めませんでした。",
    CHARACTER_FALLBACK_LOAD_FAILED: "キャラクターの代替画像を確認できませんでした。設定から配布データを再取得してください。",
    ...onlineFormationEntryMessages,
    STORAGE_LOCK_UNAVAILABLE: "このブラウザーでは素材データを安全に確認できません。",
    STORAGE_BUSY: "別の保存または復旧処理が実行中です。処理が終わってから、もう一度お試しください。",
    SCENE_ENTRY_STORAGE_FAILED: "保存済みの素材データを確認できませんでした。",
    ASSET_IMPORT_RECOVERY_REQUIRED: "素材データの処理が終わってから、もう一度お試しください。",
    AUDIO_PLAYBACK_FAILED: "音声を再生できませんでした。",
    VIDEO_PLAYBACK_FAILED: "動画を再生できませんでした。",
    GRAPHICS_INTERRUPTED: "画面の描画が一時的に中断されました。",
    GRAPHICS_RESTORE_FAILED: "画面の描画を再開できませんでした。",
    GRAPHICS_DRAW_FAILED: "ゲーム画面を描画できませんでした。",
    SCENE_ANIMATION_FAILED: "画面のアニメーションを続けられませんでした。",
  };
  const showSceneError = (detail, code, failure) => {
    const text = failure?.reason === "writer_stop_unconfirmed" ? writerStopMessage :
      failure?.userMessage ?? (Object.hasOwn(sceneErrors, code) ? sceneErrors[code] : undefined);
    const message = failure?.dictionaryRepair && text
      ? text + "タイトルの設定から「使用中の辞書を再取得」をお試しください。"
      : text;
    showError(detail, message, code, failure);
  };
  const dismissError = document.querySelector("#dismiss-scene-error");
  if (dismissError) dismissError.onclick = () => {
    document.querySelector("#error").hidden = true;
    closeStorageWait?.();
  };
  const rendering = await boundary(() => new WebGLRenderer(document.querySelector("#scene"), showSceneError,
    {selectableText:true, ...(trial ? {maxPixelRatio:TRIAL_MAX_DEVICE_PIXEL_RATIO} : {})}));
  if (!rendering.ok) return {...rendering,
    startupCode: rendering.code ?? "GRAPHICS_INITIALIZE_FAILED",
    startupMessage: rendering.code === "GRAPHICS_UNSUPPORTED"
      ? "このブラウザーではゲーム画面を描画できません。WebGL 2 に対応したブラウザーでお試しください。"
      : "ゲーム画面の描画を開始できませんでした。"};
  const renderer = rendering.value;
  if (signal?.aborted) {
    renderer.destroy();
    signal.throwIfAborted();
  }
  const audio = trial ? null : new AudioSystem((detail, code, failure) =>
    showError(detail, audioErrorMessages[code] ?? "音声を再生できませんでした。", code ?? "AUDIO_PLAYBACK_FAILED", failure));
  onAudio(audio);
  const audioDecoder = trial ? verifyTrialAudio : (data, assets) => audio.prepare(data, assets);
  const sceneAssets = createAssets({audioDecoder});
  const setLoading = installTransitionLoading(sceneAssets, wasm, {trial});
  const distributionIdentity = name => ({version:distribution.version,
    generation:sceneAssets.dictionaryGenerationId ?? (name === "title" ? 0 : null)});
  const view = new SceneView(renderer, sceneAssets, {
    audio,
    titleFade:trial ? null : document.querySelector("#title-fade"),
    boundedPreparation:trial,
    setLoading,
    onError: showSceneError,
    distributionIdentity,
    isCurrent: ticket => {
      const identity = distributionIdentity(ticket.name);
      return ticket.version === identity.version && ticket.generation === identity.generation;
    },
  });
  onView(view);
  const questSceneTransition = Symbol();
  const runtime = new SceneRuntime(wasm, view, distribution.readScene, questSceneTransition, {trial, core});
  view.canTransition = (name, authorization) => {
    if (["scene_downloading", "loading_assets"].includes(name)) return fail("この画面は配布準備中に表示されます。");
    const questController = authorization === questSceneTransition;
    if (["loading", "quest/quest_battle"].includes(name) && !questController)
      return fail("クエストの開始処理が必要です。");
    if (runtime.questBattle && !runtime.questBattle.completed &&
        !(questController && ["loading", "quest/quest_battle", "quest/quest_result"].includes(name)))
      return fail("クエストの戦闘中は画面を切り替えられません。");
    return ok(null);
  };
  return ok({runtime, view, audio, sceneAssets, questSceneTransition, sceneErrors, showError, showSceneError});
}
