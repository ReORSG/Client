import {boundary, digest, fail, ok} from "../shared/io.js";
import {setRustCore} from "../shared/rust-core.js";
import {resolveStartupBuild, syncActiveBuildDictionary} from "../distribution/build/runtime/client-build-startup.js";
import {openBuildFile, selectClientBuild} from "../distribution/build/runtime/client-build-storage.js";
import {recoverBuildDictionary} from "../distribution/build/update/client-build-dictionary-journal.js";
import {validateStaticSources} from "../distribution/static-source-validation.js";
import {ACTIVE_DICTIONARY_PATH} from "../game-data/dictionary/generation/dictionary-pointer.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";

let validateDistributionSources;
let initializedBuildWasm;
const WASM_PATH = "pkg/reorsg_client_bg.wasm";
const MANIFEST_PATH = "static_manifest.json";

// Use the activated Build's verified OPFS bytes for initialization. The wasm-bindgen
// default URL would otherwise leave binary selection to the browser's fetch cache.
async function initializeBuildWasm(build) {
  // The same document can return from settings or replace only its dictionary.
  // Reuse the already verified immutable Build module while the identity matches.
  if (initializedBuildWasm) {
    if (initializedBuildWasm.id !== build.id || initializedBuildWasm.hash !== build.manifestHash)
      throw Object.assign(new Error("The initialized WASM belongs to a different Client Build"), {path:WASM_PATH});
    return initializedBuildWasm.module;
  }
  const manifestBytes = await (await openBuildFile(build.id, MANIFEST_PATH)).arrayBuffer();
  if (await digest(manifestBytes) !== build.manifestHash)
    throw Object.assign(new Error("Active Client Build manifest hash mismatch"), {path:MANIFEST_PATH});
  const manifest = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(manifestBytes));
  const entry = manifest.files.find(file => file.path === "./" + WASM_PATH && file.kind === "wasm");
  if (manifest.client_build_id !== build.id || !entry)
    throw Object.assign(new Error("Active Client Build WASM entry missing"), {path:WASM_PATH});
  const file = await openBuildFile(build.id, WASM_PATH);
  if (file.size !== entry.size_bytes)
    throw Object.assign(new Error("Active Client Build WASM size mismatch"), {path:WASM_PATH,
      expected_size:entry.size_bytes, actual_size:file.size});
  const bytes = await file.arrayBuffer();
  const hash = await digest(bytes);
  if (hash !== entry.sha256)
    throw Object.assign(new Error("Active Client Build WASM hash mismatch"), {path:WASM_PATH,
      expected_sha256:entry.sha256, actual_sha256:hash});
  const module = await import("../pkg/reorsg_client.js");
  await module.default({module_or_path:bytes});
  initializedBuildWasm = {id:build.id, hash:build.manifestHash, module};
  return module;
}

function changedServiceWorker() {
  return {...fail("起動中にService Workerが切り替わりました。ページを開き直してください。"),
    startupCode:"CLIENT_BUILD_MISMATCH", diagnostic:"service_worker_controller_changed"};
}

export async function prepareStartupBuild(initializeLocalSettings, signal, waitForStorage = false) {
  if (!window.isSecureContext || !navigator.storage?.getDirectory || !navigator.serviceWorker)
    return {...fail("Missing secure context, local file storage or Service Worker support"),
      startupCode: "BROWSER_UNSUPPORTED",
      startupMessage: "オフライン保存に対応したブラウザーで、HTTPSのアドレスを開いてください。"};
  const pageId = Number(document.querySelector('meta[name="client-build-id"]')?.content);
  const startupBuild = await resolveStartupBuild(pageId);
  signal?.throwIfAborted();
  if (!startupBuild.ok) return startupBuild;
  if (startupBuild.value?.pending) return fail("試験起動中はゲームを開始できません。");
  const wasmAttempt = await boundary(() => initializeBuildWasm(startupBuild.value.active));
  signal?.throwIfAborted();
  if (startupBuild.value.controller !== navigator.serviceWorker.controller)
    return changedServiceWorker();
  if (!wasmAttempt.ok) return {...wasmAttempt,
    exception:wasmAttempt.exception, logContext:{stage:"initialize_wasm", path:wasmAttempt.exception?.path ?? "pkg/reorsg_client.js",
      expected_build_id:startupBuild.value.active.id,
      expected_sha256:wasmAttempt.exception?.expected_sha256, actual_sha256:wasmAttempt.exception?.actual_sha256,
      expected_size:wasmAttempt.exception?.expected_size, actual_size:wasmAttempt.exception?.actual_size},
    startupCode: "WASM_INITIALIZE_FAILED",
    startupMessage: "ゲームの実行に必要な WebAssembly を読み込めませんでした。ページを再読み込みしてください。"};
  const wasm = wasmAttempt.value;
  const versioned = startupBuild.value.active;
  selectClientBuild(versioned);
  validateDistributionSources ??= (files, unavailable, scenePaths) =>
    validateStaticSources(wasm, files, unavailable, scenePaths);
  setRustCore(wasm);
  initializeLocalSettings();
  const dictionaryRecovery = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    signal?.throwIfAborted();
    await recoverBuildDictionary({locked:true});
    signal?.throwIfAborted();
    return boundary(() => syncActiveBuildDictionary(versioned, signal));
  }, {wait:waitForStorage, signal}));
  signal?.throwIfAborted();
  if (!dictionaryRecovery.ok) return {...dictionaryRecovery,
    exception:dictionaryRecovery.exception,
    startupCode:dictionaryRecovery.code ?? "DICTIONARY_RECOVERY_FAILED",
    startupMessage:"中断した素材辞書の切り替えを復旧できませんでした。",
    logContext:{stage:"recover_build_dictionary",
      path:dictionaryRecovery.exception?.assetPath ?? ACTIVE_DICTIONARY_PATH},
  };
  const dictionaryPointer = dictionaryRecovery.value;
  if (!dictionaryPointer.ok) return {...dictionaryPointer,
    exception:dictionaryPointer.exception,
    startupCode:dictionaryPointer.code ?? "DICTIONARY_POINTER_SYNC_FAILED",
    startupMessage:"使用中の素材辞書の参照情報を確認できませんでした。",
    logContext:{stage:"sync_active_dictionary_pointer", path:ACTIVE_DICTIONARY_PATH},
  };
  if (startupBuild.value.controller !== navigator.serviceWorker.controller)
    return changedServiceWorker();
  return ok({wasm, pageId, versioned, interrupted:startupBuild.value.interrupted, validateDistributionSources});
}
