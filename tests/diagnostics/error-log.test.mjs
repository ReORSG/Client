import assert from "node:assert/strict";
import test from "node:test";
import {File as NodeFile} from "node:buffer";
import core from "../support/wasm-core.mjs";
import {createErrorEvent} from "../../web/shared/error-log-event.js";
import {appendLogLine, initializeLogFile, snapshotLog} from "../../web/shared/error-log-storage.js";
import {installErrorLogExport} from "../../web/shared/error-log-export.js";
import {reportError, startErrorLog} from "../../web/shared/error-log.js";
import {SceneView} from "../../web/scene/rendering/scene-view.js";

test("diagnostics preserve the verified active version and ignore candidate page identity", () => {
  const document = {querySelector: () => ({content:"42"})};
  const activeClientIdentity = {buildId:17, clientVersion:"release-β+001"};
  const recorded = createErrorEvent("CLIENT_BUILD_UPDATE_FAILED", {document, activeClientIdentity});
  assert.equal(recorded.client_build_id, 17);
  assert.equal(recorded.client_version, "release-β+001");
  assert.equal(createErrorEvent("CLIENT_BUILD_UPDATE_FAILED", {document}).client_version, "");
});

test("PWA error log sharing starts only from a second tap and keeps a download fallback", async t => {
  if (!globalThis.File) {
    Object.defineProperty(globalThis, "File", {configurable:true, value:NodeFile});
    t.after(() => delete globalThis.File);
  }
  const result = {};
  const actions = new Map();
  const control = label => ({
    hidden:true,
    addEventListener(_event, handle) { actions.set(label, handle); },
    removeAttribute() { delete this.href; },
  });
  const download = control("download"), save = control("save"), shareButton = control("share");
  download.parentElement = {querySelector:selector => ({
    "[data-error-log-result]":result, "[data-error-log-save]":save,
    "[data-error-log-share]":shareButton,
  })[selector]};
  const revoked = [];
  let calls = 0;
  let shared;
  const blob = new Blob(["diagnostic\n"]);
  let prepareSnapshot = async () => ({blob});
  const page = control("page");
  installErrorLogExport(download, {
    snapshot:() => prepareSnapshot(),
    onError:exception => assert.fail(exception),
    share:{
      canShare:() => true,
      share(payload) {
        calls++;
        shared = payload.files[0];
        throw new DOMException("dismissed", "AbortError");
      },
    },
    urls:{createObjectURL:() => "blob:test", revokeObjectURL:url => revoked.push(url)},
    page,
  });
  await actions.get("download")();
  assert.equal(calls, 0);
  assert.equal(save.href, "blob:test");
  assert.equal(save.download, "error.log");
  assert.equal(shareButton.hidden, false);
  assert.deepEqual(revoked, []);
  const sharing = actions.get("share")();
  assert.equal(calls, 1);
  await sharing;
  assert.equal(shared.name, "error.log");
  assert.equal(await shared.text(), "diagnostic\n");
  assert.equal(save.hidden, false);
  actions.get("page")();
  assert.deepEqual(revoked, ["blob:test"]);
  assert.equal(save.hidden, true);

  let finishPreparation;
  prepareSnapshot = () => new Promise(resolve => { finishPreparation = resolve; });
  const preparing = actions.get("download")();
  actions.get("page")();
  finishPreparation({blob});
  await preparing;
  assert.equal(save.hidden, true);
  assert.equal(save.href, undefined);
  assert.equal(result.textContent, "");
  assert.equal(download.disabled, false);
});

test("manifest diagnostics include verification facts without copying exception text or URL secrets", () => {
  const exception = new TypeError("token=secret\nC:\\Users\\private\\asset");
  exception.cause = new Error("Authorization: Bearer other-secret");
  exception.stack = "TypeError: token=secret\n    at prepare (https://test.local/data/distribution.js?key=private:27:4)";
  const record = createErrorEvent("GAME_DATA_CORRUPT", {
    component:"static_distribution", operation:"compare_build_ids",
    detail:{diagnostic:"client_build_id_mismatch", path:"static_manifest.json",
      expected_build_id:100, actual_build_id:200, authorization:"hidden"},
    exception, origin:"https://test.local",
    document:{querySelector:() => ({content:"100"})},
  });
  assert.equal(record.error_code, "client_build_id_mismatch");
  assert.equal(record.client_build_id, 100);
  assert.deepEqual(record.context, {path:"static_manifest.json", diagnostic:"client_build_id_mismatch",
    expected_build_id:100, actual_build_id:200, support_code:"GAME_DATA_CORRUPT"});
  assert.equal(record.stack, "data/distribution.js:27:4");
  assert.deepEqual(record.causes.map(cause => cause.type), ["TypeError", "Error"]);
  assert.doesNotMatch(JSON.stringify(record), /secret|private|authorization/i);
  const checkpoint = createErrorEvent("QUEST_CHECKPOINT_RECOVERY_REQUIRED", {
    detail:{path:"./.cache/quest.json",candidate_path:"./.cache/quest.previous.json"},
  });
  assert.equal(checkpoint.context.path, ".cache/quest.json");
  assert.equal(checkpoint.context.candidate_path, ".cache/quest.previous.json");
  const localPath = createErrorEvent("QUEST_CHECKPOINT_RECOVERY_REQUIRED", {
    detail:{path:"./.cache/private.json"},
  });
  assert.equal(localPath.context.path, undefined);
});

test("dictionary repair logs distinguish the unavailable generation and the replacement candidate", () => {
  const detail = {
    path:"dictionaries/7/asset_dictionary_manifest.json", diagnostic:"fixed_dictionary_unavailable",
    candidate_path:"dictionaries/8/css/assets_dict.json", candidate_diagnostic:"hash_mismatch",
    http_status:404, expected_dictionary_version:7, actual_dictionary_version:8,
  };
  const record = createErrorEvent("ASSET_DICTIONARY_REPAIR_FAILED",{detail});
  assert.deepEqual(record.context,{...detail,support_code:"ASSET_DICTIONARY_REPAIR_FAILED"});
  const unsafe = createErrorEvent("ASSET_DICTIONARY_REPAIR_FAILED",{
    detail:{...detail,candidate_path:"dictionaries/8/css/assets_dict.json?token=secret"},
  });
  assert.equal(unsafe.context.candidate_path,undefined);
});

test("Quest voice failures record a numbered logical reference without arbitrary audio identifiers", () => {
  const detail = {quest_id:7, diagnostic:"voice_asset_missing", voice_reference:"voice/vo_char_1001_021_hca.hca"};
  const event = createErrorEvent("QUEST_VOICE_FAILED", {component:"quest", operation:"prepare_voice", detail});
  assert.deepEqual(event.context, {...detail, support_code:"QUEST_VOICE_FAILED"});
  const unsafe = createErrorEvent("QUEST_VOICE_FAILED", {
    detail:{...detail, voice_reference:"voice/vo_char_1001_021_hca.hca?token=secret"},
  });
  assert.equal(unsafe.context.voice_reference, undefined);
});

test("OPFS log preserves committed bytes, serializes appends and exports a stable snapshot", async t => {
  let stored = null;
  let failClose = false;
  let queued = Promise.resolve();
  const handle = {
    getFile:async () => new Blob([stored]),
    async createWritable({keepExistingData}) {
      assert.equal(keepExistingData, true);
      let next;
      return {
        async write({position, data}) {
          assert.equal(position, new Blob([stored]).size);
          next = stored + data;
        },
        async close() {
          if (failClose) throw new DOMException("full", "QuotaExceededError");
          stored = next;
        },
        async abort() {},
      };
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => original ? Object.defineProperty(globalThis, "navigator", original) : delete globalThis.navigator);
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{
    locks:{request(name, options, work) {
      assert.equal(name, "client-error-log");
      assert.equal(options.mode, "exclusive");
      const current = queued.then(work);
      queued = current.catch(() => {});
      return current;
    }},
    storage:{getDirectory:async () => ({getDirectoryHandle:async name => {
      assert.equal(name, "log");
      return {getFileHandle:async (filename, {create}) => {
        assert.equal(filename, "error.log");
        if (stored === null) {
          if (!create) throw new DOMException("missing", "NotFoundError");
          stored = "";
        }
        return handle;
      }};
    }})},
  }});
  await initializeLogFile();
  assert.equal(await (await snapshotLog()).blob.text(), "");
  stored = Buffer.concat([Buffer.from('{"level":"ERROR","error_code":"'), Buffer.from([0xff]), Buffer.from('"}\n')]);
  const invalidEncoding = await snapshotLog();
  assert.equal(invalidEncoding.incomplete, true);
  assert.deepEqual(Buffer.from(await invalidEncoding.blob.arrayBuffer()), stored);
  stored = '{"level":"ERROR"';
  const first = '{"level":"ERROR","error_code":"FIRST"}\n';
  const second = '{"level":"ERROR","error_code":"SECOND"}\n';
  await Promise.all([appendLogLine(first), appendLogLine(second)]);
  await initializeLogFile();
  const snapshot = await snapshotLog();
  assert.equal(snapshot.incomplete, true);
  assert.equal(await snapshot.blob.text(), '{"level":"ERROR"\n' + first + second);
  failClose = true;
  await assert.rejects(appendLogLine(first), {name:"QuotaExceededError"});
  assert.equal(await (await snapshotLog()).blob.text(), await snapshot.blob.text());
  failClose = false;
  await appendLogLine(first);
  assert.equal(await snapshot.blob.text(), '{"level":"ERROR"\n' + first + second);
  const document = {querySelector:() => null, querySelectorAll:() => []};
  for (const [key, value] of Object.entries({addEventListener() {}, document})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  startErrorLog();
  failClose = true;
  assert.equal(await reportError("CLIENT_BUILD_UPDATE_FAILED"),false);
  failClose = false;
  assert.equal(await reportError("CLIENT_BUILD_UPDATE_FAILED"),true);
  assert.match(stored,/CLIENT_BUILD_UPDATE_FAILED/);
  const state = {scene:{scene:"gacha",assets:{se:{broken:{file:"broken"},absent:{file:"absent"},
    header:{file:"./assets/audio/effect.hca"}}}},
    audio:new Map(),ready:new Set(),
    assets:{async audio({file}) {
      if (file === "absent") throw new DOMException("Optional file missing", "NotFoundError");
      if (file.endsWith(".hca")) throw Object.assign(new Error("header_invalid: Truncated HCA"), {supportCode:"header_invalid", assetPath:file});
      throw new Error("Decoder rejected input");
    }}};
  const view = Object.assign(Object.create(SceneView.prototype), {current:state,
    onError:() => assert.fail("Optional audio must not interrupt the Scene")});
  await view.playAudio(state,"se.broken","se");
  await view.playAudio(state,"se.broken","se");
  await view.playAudio(state,"se.absent","se");
  await view.playAudio(state,"se.header","se");
  await reportError("CLIENT_BUILD_UPDATE_FAILED");
  const diagnostics = stored.split("\n").filter(line => line.includes('"diagnostic":"scene_audio_preparation_failed"'));
  assert.equal(diagnostics.length,1);
  assert.equal(JSON.parse(diagnostics[0]).context.data_type,"se");
  const header = stored.split("\n").map(line => { try { return JSON.parse(line); } catch { return null; } })
    .find(event => event?.error_code === "header_invalid");
  assert.equal(header.context.audio_diagnostic,"truncated_hca");
  assert.equal(header.context.path,"assets/audio/effect.hca");
  assert.equal(header.context.scene,"gacha");
});
