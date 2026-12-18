import {reportError, startErrorLog} from "./shared/error-log.js";
import {bootstrapRecoveryUrl, distributionBaseUrl} from "./shared/distribution-url.js";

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
