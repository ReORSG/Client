import {boundary} from "../../../shared/io.js";
import {fixedBuildScope} from "../../../shared/distribution-url.js";
import {checkPublishedClientBuild} from "../runtime/client-build-manifests.js";
import {automaticUpdatesEnabled, fetchDictionaryPolicy, readDictionaryUpdatePreference} from "../../../game-data/dictionary/release/dictionary-update-policy.js";
import {checkDictionaryRelease} from "../../../game-data/dictionary/release/dictionary-release.js";

export const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 2500;

export function updateManifestChecks(active, manual, signal, pendingResponse) {
  const build = boundary(() => checkPublishedClientBuild(active, signal, pendingResponse));
  const policy = boundary(() => fetchDictionaryPolicy(signal));
  const dictionary = boundary(async () => {
    const settings = await policy;
    if (!settings.ok || !settings.value.ok) return {reason:"運営の辞書更新設定を確認できません。",
      failure:settings.ok ? settings.value : settings};
    if (!settings.value.value.enabled) return {reason:"運営が辞書更新を停止しています。"};
    if (!manual && !await readDictionaryUpdatePreference()) return {reason:"辞書の自動更新はオフです。"};
    signal?.throwIfAborted();
    const result = await checkDictionaryRelease(signal);
    return result.ok
      ? {version:result.value.manifest.dictionary_version, release:result.value}
      : {reason:"配布中の辞書を確認できません。", failure:result};
  });
  return [build, policy, dictionary];
}

export function startStartupManifestRequest() {
  const request = createStartupManifestRequest();
  request.start();
  return request;
}

export function createStartupManifestRequest() {
  const controller = new AbortController();
  const deadline = performance.now() + STARTUP_UPDATE_CHECK_TIMEOUT_MS;
  const page = globalThis.window;
  const visibility = globalThis.document;
  let ended = false;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  let timer = setTimeout(onTimer, Math.ceil(deadline - performance.now()));
  page?.addEventListener?.("pageshow", checkDeadline);
  visibility?.addEventListener?.("visibilitychange", checkDeadline);

  function finish(status) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    page?.removeEventListener?.("pageshow", checkDeadline);
    visibility?.removeEventListener?.("visibilitychange", checkDeadline);
    if (status === "timeout") controller.abort();
    resolveReady({status, at:performance.now()});
  }
  function checkDeadline() {
    if (performance.now() >= deadline) finish("timeout");
  }
  function onTimer() {
    const remaining = deadline - performance.now();
    if (remaining > 0) {
      timer = setTimeout(onTimer, Math.ceil(remaining));
    } else {
      finish("timeout");
    }
  }
  return {
    ready,
    signal:controller.signal,
    start() {
      checkDeadline();
      if (ended || this.response) return;
      const root = fixedBuildScope();
      const url = root ? new URL("static_manifest.json", root).href : "./static_manifest.json";
      this.response = boundary(() => fetch(url, {
        cache:"no-store", mode:"same-origin", redirect:"error", signal:controller.signal,
        headers:{"X-ReORSG-Update-Manifest":"1"},
      })).then(result => {
        checkDeadline();
        const cached = result.ok && result.value.headers.has("X-ReORSG-Manifest-SHA256");
        if (result.ok && (controller.signal.aborted || cached))
          void result.value.body?.cancel().catch(() => {});
        finish(result.ok && !cached ? "response" : "failed");
        return result;
      });
    },
    cancel() {
      controller.abort();
      finish("disabled");
    },
  };
}

export async function discoverStartupUpdates(active, request) {
  const {status} = await request.ready;
  if (status !== "response" || !await automaticUpdatesEnabled() ||
      request.signal.aborted) {
    request.cancel();
    return [null, null, null];
  }
  return Promise.all(updateManifestChecks(active, false, request.signal, request.response));
}
