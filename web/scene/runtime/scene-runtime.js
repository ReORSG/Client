import {boundary, fail, ok} from "../../shared/io.js";
import {resolveBindings} from "./scene-bindings.js";
import {decodeScene, projectScene, setSceneIndex} from "./scene-schema.js";
import {beginScenePhase, measureScenePhase} from "./scene-transition-timing.js";

export const SCENE_TRANSITION_TIMEOUT_MS = 60_000;

export class SceneRuntime {
  #wasm;
  #core;
  #adapters;
  #readScene;
  #scenePaths = new Map();
  #active = null;
  #activations = new Map();
  #bindings = new Map();
  #bindingActions = new Map();
  #bindingLoad = null;
  #conditions = new Map();
  #gachaButtons = new Set();
  #drawGacha = null;
  #sceneGeneration = 0;
  #bgmSelector = null;
  #questAuthorization;
  #questLoadingOrigin;
  #trial;
  #lifetime = new AbortController();
  #drainingTransition = null;
  constructor(wasm, adapters, readScene = () => fail("Sceneの検証済み配布元がありません。"),
    questAuthorization = null, {trial = false, core = new wasm.SceneRuntimeCore()} = {}) {
    this.#wasm = wasm;
    this.#adapters = adapters;
    this.#readScene = readScene;
    this.#questAuthorization = questAuthorization;
    this.#trial = trial;
    this.#core = core;
  }
  #call(method, ...args) {
    if (!this.#core) return fail("Scene準備要求が失効しました");
    return JSON.parse(this.#core.call(method, JSON.stringify(args)));
  }
  #flag(method, ...args) { return this.#call(method, ...args).value; }
  get #index() { return new Map(this.#flag("index")); }
  get loading() { return !!this.#core && this.#flag("loading"); }
  get active() { return this.#active; }
  release() {
    this.clearSceneStack();
    this.#activations.clear();
    this.#bindingLoad = null;
    this.#active = null;
    this.#core?.free();
    this.#core = null;
    this.#lifetime.abort();
  }
  hasSceneAction(scene, action) {
    if (scene === "gacha/gacha_top" && this.#gachaButtons.has(action))
      return this.#active?.scene === scene && Object.hasOwn(this.#active.assets.ui.button, action);
    const id = this.#index.get(scene);
    return id !== undefined && [...this.#bindingActions].some(([key, name]) =>
      name === action && key.startsWith(id + "/"));
  }
  setGachaAction(names, draw) {
    this.#gachaButtons = new Set(names);
    this.#drawGacha = draw;
  }
  #bindingFor(scene, reference) {
    return this.#bindings.get(this.#index.get(scene.scene) + "/" + reference);
  }
  setIndex(index) {
    this.#bindingLoad = null;
    const result = this.#core ? setSceneIndex(this.#core, index) : fail("Scene準備要求が失効しました");
    if (result.ok) this.#scenePaths = new Map(index.scenes.map(entry => [entry.scene_name, entry.path.slice(2)]));
    return result;
  }
  clearSceneStack() {
    if (this.#core) this.#call("clearSceneHistory");
  }
  #backDestination(version, generation, target) {
    const destination = this.#call("backDestination", version, generation, target);
    if (!destination.ok) return {...destination, code:"SCENE_RETURN_FRAME_EXPIRED"};
    if (destination.value === null) return {...fail("復帰先の画面がありません。"), code:"SCENE_RETURN_FRAME_MISSING"};
    return destination;
  }
  async popScene(version, generation) {
    const destination = this.#backDestination(version, generation);
    return destination.ok ? this.transition(destination.value, version, generation, undefined, undefined, "back") : destination;
  }
  async returnToScene(name, version, generation) {
    const destination = this.#backDestination(version, generation, name);
    return destination.ok ? this.transition(destination.value, version, generation, undefined, undefined, "return") : destination;
  }
  registerBinding(scene, reference, handler) {
    if (scene?.scene === "gacha/gacha_top" && reference.startsWith("ui.button.") &&
        this.#gachaButtons.has(reference.slice("ui.button.".length))) return fail("ガチャボタンの結線が重複しています。");
    const key = this.#call("bindingKey", scene, reference, typeof handler === "function");
    if (!key.ok) return key;
    this.#bindings.set(key.value, handler);
    this.#bindingActions.delete(key.value);
    return ok(null);
  }
  setBindings(registry, scenes, handlers) {
    this.#bindingLoad = null;
    if (this.loading || this.#flag("activating")) return fail("Scene処理中です");
    const resolved = resolveBindings(registry, scenes, this.#index, handlers);
    if (!resolved.ok) return resolved;
    const gachaId = this.#index.get("gacha/gacha_top");
    if ([...this.#gachaButtons].some(name => resolved.value.has(`${gachaId}/ui.button.${name}`)))
      return fail("ガチャボタンの結線が重複しています。");
    this.#bindings = resolved.value;
    this.#bindingActions = resolved.actions;
    return ok(null);
  }
  async loadBindings(registry, handlers) {
    const token = Symbol();
    this.#bindingLoad = token;
    const loaded = await boundary(async () => {
      const snapshot = structuredClone(registry);
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
        return fail("不正なAction対応表です");
      const names = new Map([...this.#index].map(([name, id]) => [String(id), name]));
      const scenes = new Map();
      for (const id of Object.keys(snapshot)) {
        const name = names.get(id);
        if (!name) return fail("Action対応表のScene IDを確認できません。");
        const bytes = await this.#readScene(name);
        if (this.#bindingLoad !== token) return fail("Action対応表の登録が更新されました。");
        if (!bytes.ok) return bytes;
        const scene = decodeScene(this.#wasm, bytes.value, name, {fatal: true});
        if (!scene.ok) return scene;
        scenes.set(name, scene.value);
      }
      return this.setBindings(snapshot, scenes, handlers);
    });
    return loaded.ok ? loaded.value : loaded;
  }
  setButtonEnabled(scene, reference, enabled) {
    if (this.loading || !scene || this.#active !== scene) {
      return fail("stale Scene button update");
    }
    return this.#adapters.setButtonEnabled(reference, enabled);
  }
  registerCondition(name, evaluate) {
    const checked = this.#call("condition", name, typeof evaluate === "function");
    if (!checked.ok) return checked;
    this.#conditions.set(name, evaluate);
    return ok(null);
  }
  setBgmSelector(select) {
    if (typeof select !== "function") return fail("Invalid Scene BGM selector");
    this.#bgmSelector = select;
    return ok(null);
  }
  switchBgm(name, signal) {
    return this.#adapters.switchBgm(name, signal);
  }
  async transition(name, version, generation, authorization, stage, historyMode) {
    const operationAt = performance.now();
    if (!this.#core) return fail("Scene準備要求が失効しました");
    if (this.operationCheck) {
      const checked = await boundary(() => this.operationCheck());
      if (!checked.ok) return checked;
      if (!this.#core) return fail("Scene準備要求が失効しました");
    }
    const acceptedAt = performance.now();
    if (this.#drainingTransition) return this.#drainFailure();
    const previous = this.#active;
    const questAuthorized = this.#questAuthorization !== null && authorization === this.#questAuthorization;
    const inQuestLoading = questAuthorized && previous?.scene === "loading";
    if (this.#questAuthorization !== null) {
      const permitted = name === "loading" ? questAuthorized && stage?.signal && stage.beforeDrawDeadline
        : name === "quest/quest_battle" ? inQuestLoading && stage?.signal
        : name === "quest/quest_result" ? questAuthorized && ["quest/quest_battle", "user/home"].includes(previous?.scene) && stage
        : true;
      if (!permitted) return {...fail("この画面を開くためのクエスト状態を確認できません。"),
        code:"QUEST_SCENE_ENTRY_REQUIRED"};
    }
    if (previous?.scene === "loading" && this.#questLoadingOrigin &&
        !(inQuestLoading && [this.#questLoadingOrigin, "quest/quest_battle"].includes(name)))
      return fail("クエストの準備中は画面を切り替えられません。");
    const permitted = this.#adapters.canTransition?.(name, authorization);
    if (permitted?.ok === false) return permitted;
    const returningToOrigin = questAuthorized && name === this.#questLoadingOrigin &&
      (inQuestLoading || previous?.scene === "quest/quest_battle");
    const enteringBattle = inQuestLoading && name === "quest/quest_battle";
    const questContinuation = returningToOrigin ? "return" : enteringBattle;
    const historyChange = returningToOrigin && previous?.scene === "loading" ? "return" : historyMode;
    const started = this.#call("beginTransition", name, version, generation, questContinuation, historyChange);
    if (!started.ok) return started;
    const ticket = started.value;
    const timing = previous && !questAuthorized && !stage && !this.#trial
      ? {from:previous.scene, to:name, request:ticket.request, start:operationAt,
        phases:[{name:"guard", start:operationAt, end:performance.now()}]} : null;
    this.#adapters.setLoading(true, previous?.scene !== "loading");
    const result = (name !== "quest/quest_result" && (questAuthorized || stage)) || this.#trial
      ? await this.#prepareResult(ticket, stage, stage?.signal)
      : await this.#prepareWithDeadline(ticket, acceptedAt, stage, timing);
    const finished = this.#call("finishTransition", ticket, result.ok);
    if (!finished.ok) {
      const cancelled = this.#call("finishTransition", ticket, false);
      if (cancelled.ok) this.#adapters.setLoading(false);
      return finished;
    }
    if (result.ok && !enteringBattle)
      this.#questLoadingOrigin = questAuthorized && name === "loading" ? previous?.scene : undefined;
    this.#adapters.setLoading(false);
    if (timing && typeof CustomEvent === "function") {
      const end = performance.now();
      const detail = {...timing, end, ok:result.ok, phases:timing.phases.slice()};
      globalThis.window?.dispatchEvent?.(new CustomEvent("reorsg-scene-transition-timing", {detail}));
    }
    if (result.ok && this.operationAdmission) {
      const renewed = await boundary(() => this.operationAdmission());
      if (!renewed.ok) return renewed;
    }
    return result;
  }
  async #prepareResult(ticket, stage, signal, beforeDeadline, timing) {
    const prepared = await boundary(() => this.#prepare(ticket, stage, signal ?? this.#lifetime.signal, beforeDeadline, timing));
    return prepared.ok ? prepared.value : prepared;
  }
  async #prepareWithDeadline(ticket, acceptedAt, stage, timing) {
    const deadline = acceptedAt + SCENE_TRANSITION_TIMEOUT_MS;
    const controller = new AbortController();
    const sceneId = this.#index.get(ticket.name);
    const timeout = () => ({...fail("画面の準備が制限時間内に完了しませんでした。"),
      code:"SCENE_TRANSITION_TIMEOUT", path:this.#scenePaths.get(ticket.name),
      logContext:{stage:"prepare_scene", scene:ticket.name, scene_id:sceneId, request_id:ticket.request,
        elapsed_ms:Math.floor(performance.now() - acceptedAt), timeout_ms:SCENE_TRANSITION_TIMEOUT_MS}});
    const beforeDeadline = () => performance.now() < deadline;
    if (!beforeDeadline()) return timeout();
    const visibility = globalThis.document;
    const page = globalThis.window;
    const lifetime = this.#lifetime.signal;
    const abortOnRelease = () => controller.abort(lifetime.reason);
    let expire;
    let timer;
    try {
      lifetime.addEventListener("abort", abortOnRelease, {once:true});
      const expired = new Promise(resolve => {
        expire = () => {
          if (beforeDeadline()) return;
          if (!controller.signal.aborted) {
            this.#drainingTransition = controller;
            controller.abort();
          }
          resolve(timeout());
        };
        // Remaining delay = deadline minus current monotonic time, rounded up for the timer.
        timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
      });
      visibility?.addEventListener?.("visibilitychange", expire);
      page?.addEventListener?.("pageshow", expire);
      const prepared = this.#prepareResult(ticket, stage, controller.signal, beforeDeadline, timing)
        .then(result => {
          if (result.ok || beforeDeadline()) return result;
          controller.abort();
          return timeout();
        }).finally(() => {
          if (this.#drainingTransition === controller) this.#drainingTransition = null;
        });
      return await Promise.race([expired, prepared]);
    } finally {
      clearTimeout(timer);
      lifetime.removeEventListener("abort", abortOnRelease);
      visibility?.removeEventListener?.("visibilitychange", expire);
      page?.removeEventListener?.("pageshow", expire);
    }
  }
  #drainFailure() {
    return {...fail("前の画面準備が終了するまでお待ちください。"), code:"SCENE_TRANSITION_DRAINING"};
  }
  async #load(name, signal, beforeDeadline = () => true, layerOnly = false, timing) {
    signal?.throwIfAborted();
    if (!this.#core) return fail("Scene準備要求が失効しました");
    const index = this.#index;
    if (!index.has(name)) return {...fail("Sceneが登録されていません: " + name), code:"SCENE_DATA_MISSING"};
    const ready = layerOnly ? ok(null) : await measureScenePhase(timing, "entry_guard", () => this.#adapters.checkEntry(name, signal));
    signal?.throwIfAborted();
    if (!this.#core || !beforeDeadline()) return fail("Scene準備要求が失効しました");
    if (!ready.ok) return ready;
    const bytes = await measureScenePhase(timing, "scene_read", () => this.#readScene(name, signal), name);
    signal?.throwIfAborted();
    if (!this.#core || !beforeDeadline()) return fail("Scene準備要求が失効しました");
    if (!bytes.ok) {
      if (bytes.kind === "invalid_published_data") return {...bytes, code: "PUBLISHED_SCENE_INVALID"};
      return {...bytes, code: bytes.kind === "missing" ? "SCENE_DATA_MISSING" : "SCENE_DATA_READ_FAILED",
        retryScene: name};
    }
    const path = this.#scenePaths.get(name);
    const projection = await measureScenePhase(timing, "scene_parse", () => boundary(() =>
      projectScene(this.#wasm, new TextDecoder("utf-8", {fatal:true}).decode(bytes.value), name,
        reference => measureScenePhase(timing, "asset_resolution", () => this.#adapters.assets.resolveSceneReference(reference, signal), reference.name))), name);
    signal?.throwIfAborted();
    if (!this.#core || !beforeDeadline()) return fail("Scene準備要求が失効しました");
    if (!projection.ok) return {...projection, exception:projection.exception,
      code:projection.code ?? "SCENE_DATA_INVALID", path:projection.exception?.assetPath ?? path};
    const result = projection.value;
    if (!result.ok) return {...result, code:"SCENE_DATA_INVALID", path};
    const scene = result.value;
    let questCatalogCurrent;
    let routes;
    const conditions = [...this.#conditions.keys()];
    if (!layerOnly && name === "quest/quest_select" && this.gameAssets) {
      const gameAssets = this.gameAssets;
      const revision = gameAssets.questCatalogRevision;
      questCatalogCurrent = () => this.gameAssets === gameAssets && gameAssets.questCatalogRevision === revision;
      const questRoutes = gameAssets.questRoutes();
      if (!questRoutes.ok) return {...questRoutes, code:"QUEST_ROUTE_DICTIONARY_UNAVAILABLE"};
      const checked = this.#call("questSelectionIssues", scene, questRoutes.value, conditions);
      if (!checked.ok || checked.value.quest) {
        const issue = checked.value?.quest;
        return {...fail(issue ? `${issue.name}: Quest 遷移ボタンを一意に解決できません (${issue.reason})`
          : checked.error), code:"SCENE_DATA_INVALID", path, diagnostic:"quest_route_binding_invalid"};
      }
      routes = checked.value.transition_error ? fail(checked.value.transition_error) : ok(checked.value.transition);
    }
    if (!layerOnly && name === "gacha/gacha_top") {
      const invalid = [...this.#gachaButtons].find(button => scene.assets.ui.button[button]?.transition);
      if (invalid) return {...fail(`ui.button.${invalid}: ガチャボタンにScene遷移は設定できません。`),
        code:"SCENE_DATA_INVALID", path, diagnostic:"gacha_button_transition"};
    }
    routes ??= this.#call("transitionIssue", scene, conditions);
    if (!routes.ok || routes.value) {
      const issue = routes.value;
      const reason = issue ? issue.reference + ": " +
        (issue.missingCondition ? "unregistered condition " + issue.condition : "unregistered Scene " + issue.scene)
        : routes.error;
      return {...fail(reason), code:"SCENE_DATA_INVALID", path,
        diagnostic:issue?.missingCondition ? "scene_transition_condition_missing" : "scene_transition_invalid"};
    }
    return {...ok(scene), questCatalogCurrent};
  }
  async #loadOverlays(scene, signal, beforeDeadline) {
    if (!scene.overlays?.length) return ok([]);
    const documents = new Map([[scene.scene, scene]]);
    for (const document of documents.values()) {
      for (const name of document.overlays ?? []) {
        if (documents.has(name)) continue;
        const loaded = await this.#load(name, signal, beforeDeadline, true);
        if (!loaded.ok) return loaded;
        documents.set(name, loaded.value);
      }
    }
    const resolved = this.#call("resolveOverlayOrder", scene, Object.fromEntries(documents));
    if (!resolved.ok) return resolved;
    if (resolved.value.error) return {...fail(resolved.value.error), code:"SCENE_DATA_INVALID",
      scene:scene.scene, path:this.#scenePaths.get(scene.scene), overlayPath:resolved.value.path};
    return ok(resolved.value.order.map(name => documents.get(name)));
  }
  async checkReady(name, version, generation, signal) {
    const ticket = {name, version, generation};
    const checked = await boundary(async () => {
      const loaded = await this.#load(name, signal);
      if (!loaded.ok) return loaded;
      const overlays = await this.#loadOverlays(loaded.value, signal);
      if (!overlays.ok) return overlays;
      const ready = await this.#adapters.validateCritical(loaded.value, undefined, {signal, overlays:overlays.value});
      signal?.throwIfAborted();
      if (!ready.ok) return ready;
      if (loaded.questCatalogCurrent && this.gameAssets?.questRouteProgress) {
        const progress = await this.gameAssets.questRouteProgress();
        signal?.throwIfAborted();
        if (!progress.ok) return progress;
        if (!loaded.questCatalogCurrent()) return fail("Questデータが変更されました。");
      }
      return this.#adapters.isCurrent(ticket) ? ok(null) : fail("Scene準備中に配布データが変更されました");
    });
    return checked.ok ? checked.value : checked;
  }
  async #prepare(ticket, stage, signal, beforeDeadline = () => true, timing) {
    signal?.throwIfAborted();
    const loaded = await this.#load(ticket.name, signal, beforeDeadline, false, timing);
    if (!loaded.ok) return loaded;
    const scene = loaded.value;
    const overlays = await this.#loadOverlays(scene, signal, beforeDeadline);
    if (!overlays.ok) return overlays;
    const bgm = this.#bgmSelector?.(scene, this.#active);
    if (bgm != null && typeof bgm !== "string") return fail("Invalid Scene BGM selection");
    signal?.throwIfAborted();
    const bindPreparation = core => {
      signal?.throwIfAborted();
      if (!this.#core || !beforeDeadline()) throw new Error("stale Scene completion");
      this.#core.bind_preparation(core, JSON.stringify(ticket));
    };
    const prepared = await this.#adapters.prepare(scene, ticket, {bgm, signal, bindPreparation, overlays:overlays.value,
      initialVisible:timing !== null && timing !== undefined, timing});
    if (!prepared.ok) return prepared;
    const current = () => !!this.#core && !signal?.aborted && beforeDeadline() &&
      this.#flag("isPending", ticket) && this.#adapters.isCurrent(ticket) &&
      (loaded.questCatalogCurrent?.() ?? true);
    let staged;
    let canCommit;
    let commitWithin;
    let committed = false;
    const verifyPrepared = () => this.#call("verifyPrepared", ticket, prepared.value.scene?.scene ?? scene.scene,
      this.#adapters.distributionIdentity?.(ticket.name) ?? ticket, scene.critical, [...prepared.value.ready]);
    try {
      if (!current()) return fail("Scene準備中に配布データが変更されました");
      const verified = verifyPrepared();
      if (!verified.ok) return verified;
      if (!verified.value)
        return {...fail("Sceneの必須素材が準備できていません"), code: "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
      if (stage) {
        const result = await stage(prepared.value, current);
        if (!result.ok) return result;
        staged = result.value;
        canCommit = result.canCommit;
        commitWithin = result.commitWithin;
        if (!current()) return fail("Scene準備中に配布データが変更されました");
      }
      if (loaded.questCatalogCurrent && this.gameAssets?.questRouteProgress) {
        const progress = await measureScenePhase(timing, "quest_route_progress", () => this.gameAssets.questRouteProgress());
        signal?.throwIfAborted();
        if (!progress.ok) return progress;
        prepared.value.questRouteProgress = progress.value;
      }
      // The Scene and its prepared Controller resources become visible in the same commit.
      const drawCurrent = () => current() && (!canCommit || canCommit()) &&
        (!stage?.beforeDrawDeadline || stage.beforeDrawDeadline());
      const commit = () => {
        if (!drawCurrent()) return fail("Scene準備要求が失効しました");
        const verified = verifyPrepared();
        if (!verified.ok) return verified;
        if (!verified.value)
          return {...fail("Sceneの必須素材が準備できていません"), code: "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        const finish = beginScenePhase(timing, "first_draw");
        let result;
        try { result = this.#adapters.commit(prepared.value, this.#active, drawCurrent); }
        finally { finish(); }
        if (typeof result?.ok !== "boolean") return fail("invalid Scene commit adapter");
        if (!result.ok) return result;
        committed = true;
        this.#active = scene;
        this.#sceneGeneration++;
        this.#activations.clear();
        staged?.publish();
        return ok(scene);
      };
      const completion = commitWithin ? await commitWithin(commit) : commit();
      return completion.ok && !committed ? fail("Scene commit was not performed") : completion;
    } finally {
      if (!committed) {
        try { staged?.dispose(); }
        finally { await this.#adapters.dispose(prepared.value); }
      }
    }
  }
  async activate(reference, context, playEffect) {
    const {activationId, version, generation} = context;
    const previous = this.#activations.get(activationId);
    if (previous) {
      const ticket = {name:this.#active.scene, version, generation};
      const current = this.#adapters.isDistributionCurrent?.(ticket) ?? this.#adapters.isCurrent(ticket);
      return previous.reference === reference && previous.version === version &&
        previous.generation === generation && current
        ? previous.result : fail("Sceneの操作が失効しました");
    }
    if (this.#drainingTransition) return this.#drainFailure();
    if (!this.#core || !this.#activationCurrent(this.#active, context))
      return fail("Scene入力を受け付けられません");
    const started = this.#call("beginActivation", activationId);
    if (!started.ok) return started;
    let resolve, reject;
    const result = new Promise((done, failed) => { resolve = done; reject = failed; });
    this.#activations.set(activationId, {reference, version, generation, result});
    this.#runActivation(reference, context, playEffect).then(resolve, reject);
    return result;
  }
  async #runActivation(reference, context, playEffect) {
    try {
      const result = await boundary(async () => {
        if (this.operationAdmission) await this.operationAdmission();
        if (!this.#activationCurrent(this.#active, context)) return fail("Sceneの操作が失効しました。");
        playEffect?.();
        return this.#activate(reference, context);
      });
      return result.ok ? result.value : result;
    } finally { if (this.#core) this.#call("finishActivation"); }
  }
  #activationCurrent(scene, {version, generation}) {
    if (scene === null || this.#active !== scene || this.loading) return false;
    const ticket = {name:scene.scene, version, generation};
    return this.#adapters.isDistributionCurrent?.(ticket) ?? this.#adapters.isCurrent(ticket);
  }
  async #activate(reference, context) {
    const scene = this.#active;
    if (!this.#activationCurrent(scene, context)) return fail("Scene入力を受け付けられません");
    if (reference === "start_game")
      return scene.scene === "title" && !this.#adapters.layers?.().at(-1)?.layerIndex ? this.transition("user/home", context.version, context.generation) : fail("タイトル画面ではありません。");
    if (scene.scene === "loading") return fail("クエストの準備中です。");
    const top = this.#adapters.layers?.().at(-1);
    if (reference === "overlay_outside")
      return top?.layerIndex && top.scene.overlay_options?.close_on_outside_tap
        ? this.#adapters.closeOverlay() : fail("Overlay outside tap is unavailable");
    if (top?.layerIndex && !reference.startsWith(top.layerIndex + "/"))
      return fail("Overlay blocks background input");
    if (reference === "home_leader")
      return scene.scene === "user/home" && this.homeLeaderTap
        ? this.homeLeaderTap() : fail("Home leader input is unavailable");
    const control = this.#call("activationControl", reference);
    if (!control.ok) return control;
    const {kind, name, layer} = control.value;
    if (layer > 0) {
      const child = this.#adapters.control?.(reference)?.state;
      if (!child) return fail("Unknown overlay Scene layer");
      if (kind === "toggle button") return this.#activateToggle(scene, reference, context);
      const button = this.#adapters.buttonData?.(reference);
      if (!button) return fail("Unknown overlay Scene button");
      const localReference = reference.slice(reference.indexOf("/") + 1);
      const binding = child.overlayAction
        ? action => child.overlayAction(localReference, action)
        : this.#bindingFor(child.scene, localReference);
      if (binding) {
        const result = await this.#activateBinding(binding, scene, button.transition, context);
        if (!result?.ok || !this.#activationCurrent(scene, context)) return result;
        if (kind === "button") {
          const events = await this.#buttonEvents(button, reference, scene, context);
          if (!events.ok) return events;
        }
        return result;
      }
      if (kind === "button") {
        const events = await this.#buttonEvents(button, reference, scene, context);
        if (!events.ok) return events;
      }
      if (!this.#activationCurrent(scene, context)) return fail("Sceneの操作が失効しました");
      return button.transition ? this.#followTransition(scene, button.transition, context) : ok(null);
    }
    if (kind === "toggle button") return this.#activateToggle(scene, reference, context);
    if (kind === "background") {
      const button = this.#adapters.buttonData
        ? this.#adapters.buttonData(reference) : scene.assets.background.main?.button;
      if (!button) return fail("unknown Scene background button");
      return button.transition ? this.#followTransition(scene, button.transition, context) : ok(null);
    }
    const button = this.#adapters.buttonData
      ? this.#adapters.buttonData(reference)
      : scene.assets.ui.button[name];
    if (!button) return fail("unknown Scene button");
    if (scene.scene === "quest/quest_select" && this.prepareOfflineQuestSortie) {
      const routes = this.gameAssets.questRoutes();
      if (!routes.ok) return routes;
      if (Object.hasOwn(routes.value, name)) {
        if (this.openOfflineAssistSelection) {
          const events = await this.#buttonEvents(button, reference, scene, context);
          if (!events.ok) return events;
          if (!this.#activationCurrent(scene, context)) return fail("Sceneの操作が失効しました");
          return this.#activateBinding(({continueTransition}) => this.openOfflineAssistSelection(
            name, routes.value[name], continueTransition, button.texts?.length === 1 ? button.texts[0].text : undefined),
            scene, button.transition, context);
        }
        return {...fail("助っ人選択画面と出撃パーティ選択画面の接続が未準備です。"), code:"QUEST_SORTIE_SCENE_UNAVAILABLE"};
      }
    }
    const directDraw = scene.scene === "gacha/gacha_top" && this.#gachaButtons.has(name) &&
      Object.hasOwn(scene.assets.ui.button, name);
    if (directDraw && button.transition) return fail("ガチャボタンにScene遷移は設定できません。");
    const events = await this.#buttonEvents(button, reference, scene, context);
    if (!events.ok) return events;
    if (!this.#activationCurrent(scene, context)) return fail("Sceneの操作が失効しました");
    if (directDraw) {
      const activation = {sceneId:this.#index.get(scene.scene), sceneGeneration:this.#sceneGeneration,
        activationId:context.activationId, category:"button", name};
      return this.#activateBinding(() => this.#drawGacha(activation), scene, null, context);
    }
    const binding = this.#bindingFor(scene, reference);
    if (binding) {
      return this.#activateBinding(binding, scene, button.transition, context);
    }
    return button.transition ? this.#followTransition(scene, button.transition, context) : ok(null);
  }
  async #buttonEvents(button, reference, scene, context) {
    const events = await this.#adapters.applyEvents(button.events ?? [], reference);
    if (!events.ok) return events;
    if (!button.events?.length) return ok(null);
    const commands = this.#call("overlayCommands", button);
    if (!commands.ok) return commands;
    const current = () => this.#activationCurrent(scene, context);
    for (const command of commands.value) {
      if (!current()) return fail("Sceneの操作が失効しました");
      const changed = command.type === "open_overlay"
        ? await this.#adapters.openOverlay(command.scene, reference, current)
        : await this.#adapters.closeOverlay(reference);
      if (!changed.ok) return changed;
    }
    return ok(null);
  }
  async #activateBinding(binding, scene, transition, context) {
    const started = this.#call("beginAction", Boolean(transition));
    if (!started.ok) return started;
    let active = true;
    const continueTransition = transition ? async (expectedScenes, authorization, stage) => {
      if (!active || !this.#activationCurrent(scene, context))
        return fail("Sceneの遷移要求が更新されました");
      const delegated = this.#call("delegateAction");
      if (!delegated.ok) return delegated;
      return this.#followTransition(scene, transition, context, expectedScenes, authorization, stage,
        () => active && this.#active === scene);
    } : undefined;
    let action;
    try {
      action = await boundary(() => binding({...context, sceneOwnsTransition:Boolean(transition), continueTransition}));
    } finally {
      active = false;
    }
    const decision = this.#call("completeAction", action.ok && typeof action.value?.ok === "boolean"
      ? action.value.ok : null, action.value?.allowTransition === true);
    if (!action.ok) return action;
    if (!decision.ok) return decision;
    return decision.value ? this.#followTransition(scene, transition, context) : action.value;
  }
  async #followTransition(scene, transition, context, expectedScenes, authorization, stage, pendingBinding) {
    const current = () => this.#activationCurrent(scene, context) && (!pendingBinding || pendingBinding());
    const evaluation = new this.#wasm.SceneRouteEvaluation(JSON.stringify(transition));
    let destination;
    let back = false;
    try {
      for (;;) {
        if (!current()) return fail("Sceneの遷移要求が更新されました");
        destination = JSON.parse(evaluation.step());
        if (!destination.ok || destination.value === null) return destination;
        if (destination.value.back === true) {
          back = true;
          destination = this.#backDestination(context.version, context.generation);
          if (!destination.ok) return destination;
          break;
        }
        if (typeof destination.value === "string") break;
        const {condition} = destination.value;
        const evaluate = this.#conditions.get(condition);
        if (!evaluate) return fail("未結線の遷移条件: " + condition);
        const evaluated = await boundary(() => evaluate(context));
        if (!evaluated.ok) return evaluated;
        if (typeof evaluated.value !== "boolean") return fail("遷移条件がbool値ではありません");
        if (!current() || !evaluation.submit(condition, evaluated.value)) return fail("Sceneの遷移要求が更新されました");
      }
    } finally {
      evaluation.free();
    }
    if (expectedScenes !== undefined && ![expectedScenes].flat().includes(destination.value))
      return fail("Controllerが要求したSceneと遷移先が一致しません");
    if (pendingBinding) this.#call("setJsonOwnsTransition", false);
    try {
      const result = await this.transition(destination.value, context.version, context.generation, authorization, stage, back ? "back" : undefined);
      if (result.ok) return result;
      return {...result, record:true, scene:destination.value,
        logContext:{stage:"transition_scene", ...result.logContext, origin_scene:scene.scene}};
    } finally {
      if (pendingBinding?.()) this.#call("setJsonOwnsTransition", true);
    }
  }
  async #activateToggle(scene, reference, context) {
    // The view also owns validated event-created toggles; only fixed UI has Registry bindings.
    const changed = await this.#adapters.toggle(reference, () => this.#activationCurrent(scene, context));
    if (!changed.ok) return changed;
    if (!this.#activationCurrent(scene, context)) return fail("画面が変更されました。");
    const binding = this.#bindingFor(scene, reference);
    if (!binding) return changed;
    const result = await binding({...context, toggleOn: changed.value, sceneOwnsTransition: false});
    return typeof result?.ok === "boolean" ? result : fail("Controllerの処理結果が不正です");
  }
}
