import {fail, ok} from "../../shared/io.js";

export const TITLE_PREPARE_TIMEOUT_MS = 5000;

export function titlePreparation(controller, onStart) {
  let startedAt;
  let committed = false;
  let stopped = false;
  let outcome;
  let timer;
  let resolveTimeout;
  let preparationStage = "prepare_title";
  let scenePath = "./assets/scene/scene_index.json";
  const timeout = new Promise(resolve => { resolveTimeout = resolve; });
  const page = globalThis.window;
  const visibility = globalThis.document;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    page?.removeEventListener?.("pageshow", check);
    visibility?.removeEventListener?.("visibilitychange", check);
  }
  function check() {
    if (startedAt === undefined || committed || outcome) return outcome;
    const elapsed = performance.now() - startedAt;
    if (elapsed < TITLE_PREPARE_TIMEOUT_MS) return;
    outcome = {...fail("タイトルの初回描画が制限時間内に完了しませんでした。"),
      startupCode:"TITLE_PREPARE_TIMEOUT", diagnostic:"title_prepare_timeout",
      path:scenePath,
      startupMessage:"タイトルの準備が時間内に完了しませんでした。起動をもう一度お試しください。",
      logContext:{stage:preparationStage, elapsed_ms:Math.floor(elapsed), timeout_ms:TITLE_PREPARE_TIMEOUT_MS}};
    stop();
    resolveTimeout(outcome);
    controller.abort();
    return outcome;
  }
  const stage = () => ok({publish() { committed = true; stop(); }, dispose() {}});
  stage.signal = controller.signal;
  stage.beforeDrawDeadline = () => !check();
  return {
    timeout, stop, check, stage,
    get currentStage() { return preparationStage; },
    setStage(value) { preparationStage = value; },
    setPath(path) { if (path) scenePath = path; },
    start(at = performance.now()) {
      if (stopped || startedAt !== undefined || controller.signal.aborted) return;
      startedAt = at;
      if (check()) return;
      onStart();
      // Remaining wait = absolute deadline minus the current monotonic time.
      timer = setTimeout(check, Math.max(0, Math.ceil(at + TITLE_PREPARE_TIMEOUT_MS - performance.now())));
      page?.addEventListener?.("pageshow", check);
      visibility?.addEventListener?.("visibilitychange", check);
    },
  };
}
