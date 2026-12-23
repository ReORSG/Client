import core from "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {createImportProgress, describeDirectImport, describeStagedImport, importSummary} from "../../web/asset-import/legacy/asset-import-results.js";
import {createAssetImportScreen} from "../../web/asset-import/legacy/asset-import-screen.js";
import {describeImportInterruption, importPausedMessage} from "../../web/asset-import/legacy/asset-import-errors.js";
import {runPlannedImportPhases, savePlannedImports, selectImportCandidates} from "../../web/asset-import/legacy/asset-import-plan.js";

test("material import progress displays separate read and placement counts", () => {
  const elements = new Map();
  const panel = {querySelector(id) {
    if (!elements.has(id)) elements.set(id, {removeAttribute(name) { delete this[name]; }});
    return elements.get(id);
  }};
  const progress = createImportProgress(panel, {}, new AbortController().signal);
  progress.setTotal(null);
  assert.equal(elements.get("#recovery-import-read").value, undefined);
  assert.equal(elements.get("#recovery-import-placed").value, undefined);
  progress.setTotal(3);
  progress.setCompleted(2, 1);
  assert.equal(elements.get("#recovery-import-read-count").textContent, "2 / 3（66%）");
  assert.equal(elements.get("#recovery-import-placed-count").textContent, "1 / 3（33%）");
});

test("material import results distinguish queued payloads from successful placements", () => {
  const source = {path:"fixture.png"};
  const staged = describeStagedImport(source, {state:"ready"});
  assert.match(importSummary([staged], 2, undefined, {previouslyProcessed:1, previouslyWaiting:1}),
    /^取り込み済み・配置待ち\n.*配置待ち 2件.*未処理 0件/);
  const placed = ["overwritten", "identical"].map(result => describeDirectImport(source, {result}));
  assert.match(importSummary(placed, 2), /^配置完了\n.*上書き 1件.*同一内容 1件/);
  assert.match(importSummary(placed, 2, undefined, {previousIssues:true}), /^確認が必要な項目があります/);
  assert.deepEqual(describeImportInterruption(new DOMException("Aborted", "AbortError"), true, 2, 2),
    {blockedRecovery:false, stopped:importPausedMessage});
  const blocked = describeImportInterruption({
    supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED", reason:"writer_stop_unconfirmed",
  }, true, 2, 2);
  assert.equal(blocked.blockedRecovery, true);
  assert.match(blocked.stopped, /終了を確認できません/);
});

test("material import result filtering resets pagination and handles empty categories", t => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {addEventListener(event, handle) { this[event] = handle; }});
    return nodes.get(id);
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {configurable:true, value:{querySelector:node}});
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  const screen = createAssetImportScreen({importMove:node("move")});
  screen.installActions({importCancel:node("cancel")});
  const entries = Array.from({length:26}, (_, i) =>
    ({kind:i === 0 ? "失敗" : "新規", path:`${i}.png`, description:"fixture"}));
  screen.showResults(entries, {});
  const text = node("#recovery-import-detail-list");
  node("#recovery-import-next").click();
  assert.equal(text.textContent, "25.png：fixture");
  const filter = node("#recovery-import-filter");
  filter.value = "失敗";
  filter.change();
  assert.equal(text.textContent, "0.png：fixture");
  assert.equal(node("#recovery-import-prev").disabled, true);
  assert.equal(node("#recovery-import-next").disabled, true);
  filter.value = "保留";
  filter.change();
  assert.equal(text.textContent, "該当する項目がありません。");
});

test("large material candidate scans yield to cancellation and keep exact counts", async () => {
  for (const total of [10_000, 40_000]) {
    const files = Array.from({length:total}, (_, index) => ({
      name:`${index}.${index % 2 ? "png" : "txt"}`, size:32,
      useFile() { assert.fail("Candidate enumeration must not read payloads"); },
    }));
    const controller = new AbortController();
    let cancelledCount = 0;
    setTimeout(() => controller.abort(), 0);
    await assert.rejects(selectImportCandidates(files, () => { cancelledCount++; }, controller.signal),
      {name:"AbortError"});
    assert.ok(cancelledCount > 0 && cancelledCount < total / 2);
    let excluded = 0;
    const selected = await selectImportCandidates(files, () => { excluded++; });
    assert.equal(selected.length, total / 2);
    assert.equal(excluded, total / 2);
  }
});

test("initial import checks dictionary destinations from metadata before opening candidate payloads", async () => {
  const candidates = ["unrelated", "duplicate name", "direct", "another", "shared"].map(name => ({
    name, useFile:() => assert.fail("Priority discovery must not read a payload"),
  }));
  const destinations = new Map([["duplicate name", ["first.png", "progress.png"]], ["direct", ["progress.png"]],
    ["shared", ["first.png"]]]);
  const phases = [];
  await runPlannedImportPhases(candidates, {needed:new Set(["progress.png"]),
    candidatePaths:source => destinations.get(source.name) ?? [],
    run(sources, priority) { phases.push([priority, sources.map(source => source.name)]); return true; },
    afterPriority() {},
  });
  assert.deepEqual(phases, [[true, ["duplicate name", "direct", "shared"]], [false, ["unrelated", "another"]]]);
  const controller = new AbortController();
  const checked = [];
  await assert.rejects(runPlannedImportPhases(candidates, {
    needed:new Set(["progress.png"]), signal:controller.signal,
    async candidatePaths(source) {
      checked.push(source.name);
      controller.abort();
      return [];
    },
    run() { assert.fail("Cancelled discovery must not place assets"); },
    afterPriority() { assert.fail("Cancelled discovery must not open a preview"); },
  }), {name:"AbortError"});
  assert.deepEqual(checked, ["unrelated"]);
});

test("initial import commits priority destinations before displaying progress and placing the remaining assets", async () => {
  const events = [];
  const make = name => ({name, useFile:work => work({name})});
  let attempts = 0;
  await runPlannedImportPhases([make("later.png"), make("progress.png"), make("atlas.png")], {
    needed:new Set(["progress.png"]), candidatePaths:source => [source.name],
    afterPriority() {
      if (attempts++ === 0) {
        events.push("discover atlas");
        return new Set(["atlas.png"]);
      }
      events.push("progress Scene");
    },
    run(sources) {
      const planned = sources.map(source => {
        events.push("plan " + source.name);
        return {source, result:{paths:[source.name], hash:"verified"}};
      });
      return savePlannedImports(planned, {
        skipped:new Set(), job:{controller:new AbortController()},
        importFile:async ({file}) => ({ok:true,value:{status:"dictionary_matched",file}}),
        onCandidateStart() {},
        onCandidateResult(source, result) {
          assert.equal(result.ok,true);
          events.push("place " + source.name);
          return true;
        },
      });
    },
  });
  assert.deepEqual(events, ["plan progress.png","place progress.png","discover atlas","plan atlas.png","place atlas.png",
    "progress Scene","plan later.png","place later.png"]);
});
