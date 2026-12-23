import {installHomeVoice} from "../scene/media/home-voice.js";
import {audioErrorMessages} from "../game-data/catalog/game-data-diagnostics.js";
import {QuestPresentation} from "./battle/presentation/quest-presentation.js";
import {QuestBattleHud} from "./battle/presentation/quest-battle-hud.js";
import {installQuestFieldController} from "./battle/field/quest-field-controller.js";
import {installQuestBattleLifecycle} from "./battle/quest-battle-lifecycle.js";
import {QuestVoiceController} from "./battle/voice/quest-voice.js";
import {installQuestForeground} from "./battle/quest-foreground.js";
import {installLocalDataUI} from "../storage/deletion/local-data-ui.js";
import {hasBoundOperationSession, verifyLocalOperationSession} from "../storage/offline-store.js";

export function installLocalControllers(runtime, view, audio, showError, {openSettings, assetSettings, repairResultScene, beforeSettingsManagement, verifyForeground}) {
  runtime.questPresentation = new QuestPresentation();
  runtime.questEvents = new EventTarget();
  runtime.questVoice = new QuestVoiceController(runtime.questPresentation,audio,view.assets,
    event=>runtime.questEvents.dispatchEvent(new CustomEvent(event.kind,{detail:event})),
    (detail,code)=>showError(detail,audioErrorMessages[code]??"クエストの音声を再生できませんでした。",code??"QUEST_VOICE_FAILED"));
  const localDataUI = installLocalDataUI(view, {
    beforeOpen:beforeSettingsManagement,
    stopVoice: () => runtime.questVoice.stop(),
    itemBalances: state => runtime.gameAssets.itemBalances(state),
    prepareOwnershipReset: (state, placement, resetOwnership) => resetOwnership
      ? runtime.gameAssets.prepareOwnershipReset(state, placement, {storageLocked:true})
      : runtime.gameAssets.preparePlacementReset(state, placement, {storageLocked:true}),
  });
  const {deletionUI} = localDataUI;
  runtime.localSettingsBusy = () => deletionUI.busy;
  let presentationSpeed = 1;
  const renderQuestHud = now => {
    const speed = questHud.render(runtime.gameAssets.activeQuestBattleHud(), battleLifecycle.questInputAvailable());
    if (speed === presentationSpeed) return;
    const changed = runtime.questPresentation.changeSpeed(now, speed);
    if (!changed.ok) throw new Error(changed.error);
    presentationSpeed = speed;
  };
  const fieldController = installQuestFieldController(runtime, view);
  const questHud = new QuestBattleHud(document.querySelector("#quest-battle-hud"), async option => {
    if (!battleLifecycle.questInputAvailable()) return;
    const battle = runtime.questBattle;
    try {
      if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
      if (runtime.questBattle !== battle || !battleLifecycle.questInputAvailable()) return;
      const now = performance.now();
      runtime.gameAssets.changeActiveQuestOption(option, now);
      renderQuestHud(now);
    } catch (error) {
      showError(error, "クエストの戦闘設定を変更できませんでした。", "QUEST_OPTION_FAILED");
    }
  }, async (kind, instance_id) => {
    if (!battleLifecycle.questInputAvailable()) return;
    const battle = runtime.questBattle;
    try {
      if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
      if (runtime.questBattle !== battle || !battleLifecycle.questInputAvailable()) return;
      const acquired = runtime.gameAssets.selectActiveQuestAction({kind, instance_id});
      if (!acquired.ok) throw new Error(acquired.error);
      renderQuestHud(performance.now());
    } catch (error) {
      showError(error, "戦闘の行動を予約できませんでした。", "QUEST_ACTION_FAILED");
    }
  }, () => fieldController.preparedPortrait);
  runtime.deferQuestRevivalHp = update => questHud.deferRevivalHp(update);
  runtime.cancelQuestInput = () => { view.cancelPointer(); questHud.cancelGestures(); };
  let presentationFailed = false;
  view.onCommit = name => {
    presentationFailed = false;
    battleLifecycle.clearEntryRecovery();
    fieldController.clearDamage();
    fieldController.dispose();
    if (runtime.questBattle?.completed) battleLifecycle.disposeQuestBattle();
    questHud.cancelGestures();
    runtime.questVoice.stop();runtime.questPresentation.clear();deletionUI.setScene(name);
    presentationSpeed = 1;
    openSettings.hidden = name !== "title";
    if (name !== "title" && assetSettings.open) assetSettings.close();
  };
  const disposeHomeVoice = installHomeVoice(runtime, view, audio);
  let frame = null;
  let disposeForeground = null;
  const battleLifecycle = installQuestBattleLifecycle(runtime, showError, {repairResultScene});
  const tick = () => {
    frame = requestAnimationFrame(tick);
    if (presentationFailed) return;
    try {
      if (runtime.questBattle && view.renderer.restoreFailed) throw new Error("WebGLの描画を復旧できませんでした。");
      const now = performance.now();
      battleLifecycle.tickClock(now);
      renderQuestHud(now);
      runtime.questVoice.tick(now, runtime.questBattle?.waveAwaitingDisplay);
      fieldController.renderFrame();
      if (fieldController.hasField && runtime.gameAssets.questForeground)
        questHud.presentRevivalEvents(runtime.questPresentation.takeRevivalEvents());
      battleLifecycle.advance();
    } catch (error) {
      presentationFailed = true;
      battleLifecycle.stopForPresentationFailure();
      runtime.cancelQuestInput();
      fieldController.dispose();
      questHud.render(null);
      showError(error, "クエストの演出を続けられませんでした。", "QUEST_PRESENTATION_FAILED");
    }
  };
  runtime.disposeLocalControllers = () => {
    disposeHomeVoice();
    disposeForeground?.();
    if (frame !== null) cancelAnimationFrame(frame);
    runtime.questResults?.waveTransition(false);
    battleLifecycle.disposeRetry();
    fieldController.clearDamage();
    fieldController.disconnectAssets();
    fieldController.dispose();
    battleLifecycle.disposeQuestBattle();
    runtime.gameAssets.detachQuestClock();
    questHud.destroy();
    localDataUI.dispose();
    runtime.questVoice.destroy();
    openSettings.hidden = true;
    if (assetSettings.open) assetSettings.close();
  };
  return {
    deletionUI,
    start(discardUnconfirmed) {
      disposeForeground = installQuestForeground(runtime, audio, {showError, renderer:view.renderer, verifyCurrent:verifyForeground,
        discardUnconfirmed:() => {
          deletionUI.discardUnconfirmed();
          discardUnconfirmed?.();
        }});
      frame = requestAnimationFrame(tick);
    },
  };
}
