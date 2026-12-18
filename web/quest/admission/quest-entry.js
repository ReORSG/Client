import {boundary, fail, ok} from "../../shared/io.js";
import {waitForQuestAdmissionStage} from "./quest-admission-loading.js";

export function questBattleEntry({scene, enterScene, currentScene, mount, stageField, prepareResources, display, fieldReadiness}) {
  const prepareAdmissionResources = (wave, active, admission, plan) => {
    admission.setStage("全 Wave のキャラクター表示素材を検証中", "character_resources");
    return prepareResources(wave, active, admission, plan);
  };
  const stageAdmissionField = async (acquire, target, active, admission) => {
    let resources;
    const beforeAllocation = admission && prepareResources && (async (plan, current, wave = null, writerHeld = false) => {
      const prepare = () => prepareAdmissionResources(wave, current, admission, plan);
      const prepared = writerHeld && admission.resources ? await admission.resources.withAssetWriter(prepare) : await prepare();
      if (prepared.ok) resources = prepared.value;
      return prepared;
    });
    if (beforeAllocation && admission.resources)
      beforeAllocation.verifyLocked = admission.resources.verifyLocked;
    let installed = false;
    try {
      const acquired = await acquire(active, beforeAllocation);
      if (!acquired.ok) return acquired;
      const wave = acquired.value;
      if (!active()) return fail("クエストの開始操作が更新されました。");
      if (!resources && beforeAllocation) {
        const checked = await beforeAllocation(undefined, active, wave);
        if (!checked.ok) return checked;
      }
      if (!active()) return fail("クエストの開始操作が更新されました。");
      admission?.setStage("現在の Wave の表示を準備中", "wave_presentation");
      const staged = await stageField(wave, target, active, resources);
      installed = staged.ok;
      return staged;
    } finally {
      if (!installed) resources?.dispose();
    }
  };
  async function prepareField(wave, current = () => true) {
    const target = currentScene();
    const active = () => current() && target?.scene === scene && currentScene() === target;
    if (!active()) return fail("クエストの画面が更新されました。");
    const prepared = await mount(wave.quest_id(), wave, active);
    if (prepared.ok && !active()) return fail("クエストの画面が更新されました。");
    return prepared;
  }
  const prepare = async (session, canEnter, onFailure, continueTransition, admission) => {
    if (!canEnter()) return fail("クエストの開始操作が更新されました。");
    const origin = admission?.origin ?? currentScene();
    let stage = stageField && (async (target, current) => {
      const active = () => current() && canEnter();
      if (!active()) return fail("クエストの開始操作が更新されました。");
      admission?.setStage("クエストの開始データを準備中", "checkpoint_preparation");
      return stageAdmissionField(async (current, beforeAllocation) => {
        const acquired = typeof session === "function" ? await session(current, beforeAllocation) : ok(session);
        return acquired.ok ? ok(acquired.value.wave) : acquired;
      }, target, active, admission);
    });
    if (admission) stage = waitForQuestAdmissionStage(stage, admission);
    const entered = stage
      ? await (continueTransition ?? enterScene)(scene, undefined, stage)
      : await (continueTransition ?? enterScene)(scene);
    const battle = currentScene();
    if (battle?.scene === scene && battle !== origin) admission?.trackBattle?.(battle);
    if (!admission && !continueTransition && origin && battle?.scene === scene && battle !== origin) {
      onFailure?.(() => currentScene() === battle ? enterScene(origin.scene) : ok(null));
    }
    if (!entered.ok) return entered;
    if (continueTransition && entered.value === null) return {...ok(null), noRoute:true};
    if (!stage) {
      const prepared = await prepareField(session.wave);
      if (!prepared.ok) return prepared;
    }
    return ok({
      ...display,
      replacesWaveField: Boolean(stageField),
      stageRetry: stageField && ((acquire, isCurrent, admission) => (target, current) =>
        stageAdmissionField(acquire, target, () => current() && isCurrent(), admission)),
      readiness() {
        const readiness = display.readiness();
        const field = fieldReadiness();
        return {...readiness,
          action_idle:readiness.action_idle && field.action_idle,
          effects_idle:readiness.effects_idle && field.effects_idle,
          living_units_idle:readiness.living_units_idle && field.living_units_idle,
        };
      },
      async restart(next, fieldPrepared = false, current = () => true) {
        const target = currentScene();
        const active = () => current() && target?.scene === scene && currentScene() === target;
        if (!active()) return fail("次の Wave の準備要求が失効しました。");
        const field = fieldPrepared ? ok(null) : await prepareField(next, active);
        if (!field.ok) return field;
        if (!active()) return fail("次の Wave の準備要求が失効しました。");
        const restarted = display.restart ? await display.restart(next, active) : field;
        return active() ? restarted : fail("次の Wave の準備要求が失効しました。");
      },
    });
  };
  prepare.supportsDeferredAcquisition = Boolean(stageField);
  return prepare;
}

export async function enterQuestSession({acquire, prepare, attach, current, canEnter, activateClock, detachClock, preflight,
  continueTransition, deferAcquisition = false, admission}) {
  if (typeof prepare !== "function" || (deferAcquisition && !prepare.supportsDeferredAcquisition)) return {
    ...fail("この配布にはクエスト戦闘画面の設定がありません。"),
    code:"QUEST_BATTLE_SCENE_NOT_CONFIGURED",
  };
  if (preflight && canEnter()) {
    const checked = await boundary(preflight);
    const ready = checked.ok ? checked.value : checked;
    if (!ready.ok) return ready;
  }
  let session;
  let acquisition;
  let accepting = true;
  const acquireSession = (stillCurrent = canEnter, beforeAllocation) => {
    const valid = () => accepting && stillCurrent();
    if (acquisition || !valid()) return fail("クエストの開始操作が更新されました。");
    acquisition = Promise.resolve().then(async () => {
      if (!valid()) return fail("クエストの開始操作が更新されました。");
      const outcome = await boundary(() => acquire(valid, admission, beforeAllocation));
      const acquired = outcome.ok ? outcome.value : outcome;
      if (acquired.ok) session = acquired.value;
      return acquired;
    });
    return acquisition;
  };
  if (!deferAcquisition) {
    const acquired = await acquireSession();
    if (!acquired.ok) return acquired;
  }
  let entered = false;
  let restoreScene = null;
  let cleanup;
  let savedWaveIndex;
  let result;
  try {
    result = await boundary(async () => {
      if (!canEnter()) return fail("クエストの開始操作が更新されました。");
      const display = await prepare(deferAcquisition ? acquireSession : session,
        canEnter, restore => { restoreScene = restore; }, continueTransition, admission);
      if (!display.ok) return display;
      if (display.noRoute) return ok(null);
      if (!current()) return fail("クエストの画面が更新されました。");
      if (admission?.beforeDeadline?.() === false) return fail("クエストの準備期限を過ぎました。");
      if (admission?.stillCurrent?.() === false) return fail("クエストの開始操作が更新されました。");
      const clock = activateClock(session.wave);
      if (!clock.ok) return clock;
      const controller = attach(session, display.value);
      entered = true;
      return ok(controller);
    });
  } finally {
    accepting = false;
    if (acquisition && !session) await acquisition;
    if (!entered && session) {
      cleanup = await boundary(async () => {
        try {
          savedWaveIndex = session.wave.wave_index?.();
          detachClock(session.wave);
        } finally {
          try {
            session.wave.free();
          } finally {
            await session.storage.release();
          }
        }
      });
    }
  }
  let outcome = result.ok ? result.value : result;
  if (!outcome.ok && savedWaveIndex !== undefined) {
    outcome = {...outcome, savedWaveIndex};
  }
  if (cleanup && !cleanup.ok)
    return {...outcome, ok:false, error:outcome.error ?? cleanup.error, questCleanupError:cleanup.error};
  if (entered || !restoreScene || !current()) return outcome;
  const restored = await boundary(restoreScene);
  const recovery = restored.ok ? restored.value : restored;
  if (!recovery.ok) return {...outcome, sceneRecoveryError:recovery.error};
  return recovery.value ? {...outcome, sceneRestored:true} : outcome;
}
