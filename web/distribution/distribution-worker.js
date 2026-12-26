import {boundary, fail, ok} from "../shared/io.js";
import {readActiveCacheName} from "./cache/distribution-files.js";

const ACTIVATION_TIMEOUT_MS = 10000;
const BUILD_SWITCH_TIMEOUT_MS = 60000;

export async function requestBuildWorker(type, fields = {}, worker = navigator.serviceWorker?.controller, signal) {
  if (!worker || signal?.aborted) return null;
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const interval = ["client-build-begin", "client-build-adopt-fixed"].includes(type)
      ? BUILD_SWITCH_TIMEOUT_MS : ACTIVATION_TIMEOUT_MS;
    const deadline = Date.now() + interval;
    const timeout = setTimeout(() => finish(null), interval);
    const abort = () => finish(null);
    signal?.addEventListener("abort", abort, {once:true});
    function finish(result) {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      channel.port1.close();
      resolve(result);
    }
    channel.port1.onmessage = event => finish(event.data);
    try {
      worker.postMessage({type, ...fields, deadline}, [channel.port2]);
    } catch (error) {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      channel.port1.close();
      channel.port2.close();
      reject(error);
    }
  });
}

export async function controlCandidateBuild(buildId, {prepared = false} = {}) {
  const serviceWorkers = navigator.serviceWorker;
  const registration = await serviceWorkers.getRegistration();
  const current = await requestBuildWorker("distribution-build");
  if (current?.protocol !== 1) return false;
  if (current.clientBuildId === buildId) return true;
  const canUsePrepared = prepared && current.preparedBuilds === true;
  const waiting = registration?.waiting;
  if (!waiting) return canUsePrepared;
  const candidate = await requestBuildWorker("distribution-build", {}, waiting);
  if (candidate?.protocol !== current.protocol || candidate.clientBuildId !== buildId) return canUsePrepared;
  let controllerChanged;
  const changed = new Promise(resolve => { controllerChanged = resolve; });
  serviceWorkers.addEventListener("controllerchange", controllerChanged, {once:true});
  let timeout;
  try {
    if (!(await requestBuildWorker("client-build-use-worker", {buildId}, waiting))?.ok) return canUsePrepared;
    if (serviceWorkers.controller !== waiting) {
      await Promise.race([changed, new Promise(resolve => { timeout = setTimeout(resolve, ACTIVATION_TIMEOUT_MS); })]);
    }
    const controlled = await requestBuildWorker("distribution-build");
    return controlled?.clientBuildId === buildId ||
      (prepared && controlled?.protocol === 1 && controlled.preparedBuilds === true);
  } finally {
    clearTimeout(timeout);
    serviceWorkers.removeEventListener("controllerchange", controllerChanged);
  }
}

export async function activateInitialDistribution(control, activeUrl, journal, signal) {
  const {operation_id:operationId, base_active_revision:activeName, manifest_sha256:manifestHash} = journal;
  const logContext = {stage:"activate_service_worker", api:"service_worker",
    manifest_sha256:manifestHash, operation_id:operationId, has_active:activeName !== null};
  const workerResult = await boundary(async () => {
    const registration = await navigator.serviceWorker.register("../sw.js", {scope:"./", updateViaCache:"none"});
    await waitForWorker(signal);
    return registration.active;
  });
  if (!workerResult.ok) return {...workerResult, logContext, exception:workerResult.exception};
  const worker = workerResult.value;
  if (!worker) return {...fail("オフライン起動を有効にできませんでした"),
    diagnostic:"service_worker_inactive", logContext};
  if (await readActiveCacheName(control, activeUrl) !== activeName)
    return fail("保存済み配布の参照が変更されました。再試行してください。");
  const activated = await requestActivation(worker, journal.target_identity.version, operationId);
  return activated ? ok(null) : {...fail("オフライン保存の確定に失敗しました"),
    diagnostic:"service_worker_activation_failed", logContext};
}

export async function waitForWorker(signal) {
  if (!signal) return navigator.serviceWorker.ready;
  signal.throwIfAborted();
  let abort;
  try {
    await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
    })]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

export async function requestActivation(worker, version, operationId, replacement = false) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const deadline = Date.now() + ACTIVATION_TIMEOUT_MS;
    const timeout = setTimeout(() => {
      closeResponsePort();
      resolve(null);
    }, ACTIVATION_TIMEOUT_MS);
    function closeResponsePort() {
      clearTimeout(timeout);
      channel.port1.close();
    }
    channel.port1.onmessage = event => {
      closeResponsePort();
      resolve(event.data?.ok === true);
    };
    try {
      worker.postMessage({type:"activate", version, operationId, deadline, replacement}, [channel.port2]);
    } catch (error) {
      closeResponsePort();
      channel.port2.close();
      reject(error);
    }
  });
}
