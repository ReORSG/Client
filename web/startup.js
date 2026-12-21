import {reportError, startErrorLog} from "./shared/error-log.js";
import {bootstrapRecoveryUrl, distributionBaseUrl} from "./shared/distribution-url.js";

// The layout viewport can retain its previous height after rotating a mobile browser.
// Match the visible viewport at normal zoom while leaving browser pinch zoom available.
const main = document.querySelector("main");
const visualViewport = window.visualViewport;
if (main && visualViewport) {
  const syncViewport = () => {
    const normalZoom = visualViewport.scale === 1;
    const bounds = {
      left:visualViewport.offsetLeft, top:visualViewport.offsetTop,
      width:visualViewport.width, height:visualViewport.height,
    };
    for (const [edge, value] of Object.entries(bounds)) {
      const property = "--viewport-" + edge;
      if (normalZoom && Number.isFinite(value) && (edge !== "width" && edge !== "height" || value > 0))
        main.style.setProperty(property, `${value}px`);
      else main.style.removeProperty(property);
    }
  };
  let pendingFrame;
  const scheduleViewport = () => {
    if (pendingFrame !== undefined) return;
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = undefined;
      syncViewport();
    });
  };
  syncViewport();
  visualViewport.addEventListener("resize", scheduleViewport);
  visualViewport.addEventListener("scroll", scheduleViewport);
  window.addEventListener("resize", scheduleViewport);
  window.addEventListener("pageshow", scheduleViewport);
  window.screen?.orientation?.addEventListener?.("change", scheduleViewport);
  document.addEventListener("fullscreenchange", scheduleViewport);
}

const trialId = new URL(location.href).searchParams.get("client_trial");
if (trialId === null) startErrorLog();
else document.body.inert = true;
const program = trialId === null ? import("./app.js")
  : import("./data/client-build/client-build-trial.js").then(module => module.runClientBuildTrial(trialId));
program.catch(async error => {
  const code = "STARTUP_MODULE_LOAD_FAILED";
  reportError(code, {component:"startup", operation:"import_app", exception:error, occurrence:error});
  const restored = await import("./data/client-build/client-build-startup.js")
    .then(module => module.rollbackStartupBuild({exception:error}))
    .catch(() => false);
  if (restored) return;
  if (trialId !== null) {
    location.replace(new URL("./", distributionBaseUrl()).href);
    return;
  }
  console.error(code, error);
  document.querySelector("#message").textContent =
    `ゲームの起動に必要なファイルを読み込めませんでした。ページを再読み込みしてください。\nエラーコード：${code}`;
  document.querySelector("#startup-progress").hidden = true;
  document.querySelector("#startup-progress-count").hidden = true;
  document.querySelector("#retry").disabled = true;
  document.querySelector("#redownload").disabled = true;
  document.querySelector("#recovery").hidden = false;
  document.querySelector("#reload").addEventListener("click", async () => {
    if (await globalThis.caches?.has("reorsg-bootstrap").catch(() => false)) {
      location.replace(bootstrapRecoveryUrl().href);
    } else location.reload();
  });
});
