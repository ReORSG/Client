import {boundary, fail, ok} from "../../shared/io.js";

const QUEST_LOADING_PREPARE_TIMEOUT_MS = 60_000;
const QUEST_LOADING_MIN_MS = 1000;
const QUEST_LOADING_TIMEOUT_MS = 60_000;

async function enterLoading({enter, origin, current, now, schedule, cancel, visibility, page, reportTimeout}) {
  const acceptedAt = now();
  const controller = new AbortController();
  let timeout;
  const expire = () => {
    if (timeout) return timeout;
    // Elapsed preparation time = current monotonic time minus admission acceptance time.
    const elapsedMs = now() - acceptedAt;
    if (elapsedMs < QUEST_LOADING_PREPARE_TIMEOUT_MS) return undefined;
    const message = "クエストの準備画面を時間内に表示できませんでした。";
    timeout = {...fail(message), code:"QUEST_LOADING_TIMEOUT", userMessage:message,
      timeoutDetail:{stage:"loading_scene_preparation", elapsed_ms:Math.floor(elapsedMs),
        timeout_ms:QUEST_LOADING_PREPARE_TIMEOUT_MS, origin_scene:origin.scene}};
    controller.abort();
    if (current()) reportTimeout(timeout);
    return timeout;
  };
  const beforeDrawDeadline = () => !expire() && current();
  const stage = Object.assign(() => ok(null), {signal:controller.signal, beforeDrawDeadline});
  const timer = schedule(expire, QUEST_LOADING_PREPARE_TIMEOUT_MS);
  visibility?.addEventListener("visibilitychange", expire);
  page?.addEventListener("pageshow", expire);
  try {
    const attempted = await boundary(() => enter(stage));
    const result = attempted.ok ? attempted.value : attempted;
    return timeout ?? (!result.ok || result.value === null ? expire() : undefined) ?? result;
  } finally {
    cancel(timer);
    visibility?.removeEventListener("visibilitychange", expire);
    page?.removeEventListener("pageshow", expire);
  }
}
export function questAdmissionLoading({runtime, enterScene, authorization, setStatus, reportTimeout, captureIdentity = () => () => true, captureResources,
  now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout, firstFrameTime = now,
  visibility = globalThis.document, page = globalThis.window}) {
  let busy = false;
  return async ({origin, continueTransition, current, requestCurrent = current, prepare}) => {
    if (busy || !current() || !requestCurrent() || runtime.active !== origin)
      return fail("クエストの開始操作が更新されたか、準備中です。");
    busy = true;
    try {
      const identity = captureIdentity();
      const identityCurrent = () => requestCurrent() && identity();
      const entered = await enterLoading({
        enter:stage => continueTransition ? continueTransition("loading", authorization, stage) : enterScene("loading", stage),
        origin, current:() => current() && identityCurrent(), now, schedule, cancel, visibility, page, reportTimeout,
      });
      if (!entered.ok) return entered;
      if (entered.value === null) return {...entered, noRoute:true};
      const loading = runtime.active;
      const restoreOrigin = async failure => {
        const restore = await boundary(() => enterScene(origin.scene));
        const restored = restore.ok ? restore.value : restore;
        return restored.ok ? {...failure, sceneRestored:true}
          : {...failure, sceneRecoveryError:restored.error};
      };
      const controller = new AbortController();
      const started = firstFrameTime(loading);
      if (!Number.isFinite(started)) {
        const failure = fail("クエスト準備画面の表示開始を確認できませんでした。");
        return current() ? await restoreOrigin(failure) : failure;
      }
      const elapsed = () => now() - started;
      let stage = "戦闘画面を検証中";
      let stageCode = "battle_scene_validation";
      let timeout;
      const expire = () => {
        if (timeout) return timeout;
        const elapsedMs = elapsed();
        if (elapsedMs < QUEST_LOADING_TIMEOUT_MS) return undefined;
        const message = `クエストの準備が時間内に終わりませんでした（${stage}）。`;
        timeout = {...fail(message), code:"QUEST_LOADING_TIMEOUT", userMessage:message,
          timeoutDetail:{stage:stageCode, elapsed_ms:Math.floor(elapsedMs),
            timeout_ms:QUEST_LOADING_TIMEOUT_MS, origin_scene:origin.scene}};
        controller.abort();
        if (current()) {
          setStatus(message + "安全な停止を確認しています。");
          reportTimeout(timeout);
        }
        return timeout;
      };
      const resources = captureResources?.(controller.signal);
      const stillCurrent = () => !expire() && current() && identityCurrent() && (resources?.active() ?? true);
      const valid = () => stillCurrent() && runtime.active === loading;
      // Remaining deadline = allowed duration minus time since the first committed draw.
      const timer = schedule(expire, Math.max(0, Math.ceil(QUEST_LOADING_TIMEOUT_MS - elapsed())));
      visibility?.addEventListener("visibilitychange", expire);
      page?.addEventListener("pageshow", expire);
      let monitoring = true;
      const stopMonitoring = () => {
        if (!monitoring) return;
        monitoring = false;
        cancel(timer);
        visibility?.removeEventListener("visibilitychange", expire);
        page?.removeEventListener("pageshow", expire);
      };
      const setStage = (message, code) => {
        if (!valid()) return;
        stage = message;
        stageCode = code;
        setStatus(message);
      };
      const waitMinimum = async () => {
        // Remaining display time = required minimum minus monotonic time already elapsed.
        while (elapsed() < QUEST_LOADING_MIN_MS)
          await new Promise(resolve => schedule(resolve, Math.ceil(QUEST_LOADING_MIN_MS - elapsed())));
      };
      let admitted = false;
      let battle;
      try {
        setStage(stage, stageCode);
        const beforeDeadline = () => !expire();
        const attempt = await boundary(() => expire() ?? (valid() ? prepare({
          origin, valid, beforeDeadline, stillCurrent, setStage, resources, waitMinimum, signal:controller.signal,
          trackBattle: scene => { battle = scene; },
        }) : fail("クエストの開始操作が更新されました。")));
        const result = attempt.ok ? attempt.value : attempt;
        if (result.ok && runtime.active !== loading) {
          admitted = true;
          return result;
        }
        await waitMinimum();
        const expired = expire();
        stopMonitoring();
        const needsRecovery = result.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED" || result.questCleanupError;
        const failure = expired ? {...result, ...(needsRecovery ? {timeoutDetail:expired.timeoutDetail} : expired)}
          : result;
        if (current() && (runtime.active === loading || (battle && runtime.active === battle)) &&
            !failure.questCleanupError) {
          return await restoreOrigin(failure);
        }
        return failure;
      } finally {
        stopMonitoring();
        resources?.close();
        if (!admitted) controller.abort();
        if (current()) setStatus("");
      }
    } finally {
      busy = false;
    }
  };
}

export function waitForQuestAdmissionStage(stage, {valid, waitMinimum, signal, resources}) {
  const staged = async (target, current) => {
    const active = () => current() && valid();
    if (!active()) return fail("クエストの開始操作が失効しました。");
    const prepared = stage ? await stage(target, active) : ok(null);
    if (!prepared.ok) return prepared;
    await waitMinimum();
    if (active()) return {...prepared, canCommit:active, commitWithin:resources?.commitWithin};
    prepared.value?.dispose();
    return fail("クエストの開始操作が失効しました。");
  };
  return Object.assign(staged, {signal});
}
