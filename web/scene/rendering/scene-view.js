import {rustCore} from "../../shared/rust-core.js";
import {renderGeometry} from "../../graphics/scene-geometry.js";
import {projectScene} from "../runtime/scene-schema.js";
import {SceneInput} from "../input/scene-input.js";
import {buildSceneNodes} from "./scene-drawing.js";
import {playSceneVideo} from "../media/scene-video.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {measureScenePhase} from "../runtime/scene-transition-timing.js";
import {sceneFileReadQueue} from "../assets/file-read-queue.js";
import {activateSceneAudio, disposeSceneAudio, invalidateSceneAudio, invalidateSceneAudioReference, playSceneAudio, prepareSceneAudio,
  prepareSceneBgm, switchSceneBgm} from "../media/scene-audio.js";
import {disposeSceneVisuals, invalidateSceneModel, loadSceneModel} from "../assets/scene-resources.js";
export {confirmCriticalSceneFiles} from "../startup/critical-assets.js";

export const TITLE_FADE_IN_DURATION_MS = 500;

export class SceneView {
  #destroyed = false;
  #titleFadeAnimation;
  #animationLifecycle = new AbortController();
  #pagePresent = true;
  #pendingInvalidations;
  #preparations = new Set();
  #previousDuringDraw;
  #dimImage;

  layers(state = this.current) { return state ? [state, ...(state.layers ?? [])] : []; }
  isLayerCurrent(state) { return Boolean(state && !state.disposed && this.layers().includes(state)); }
  control(reference) {
    if (!this.current || typeof reference !== "string") return null;
    const prefix = /^[1-9]\d*\//.exec(reference)?.[0];
    const layer = prefix ? Number(prefix.slice(0, -1)) : 0;
    const state = this.layers()[layer];
    const local = prefix ? reference.slice(prefix.length) : reference;
    return state && {state, reference:local};
  }

  constructor(renderer, assets, {
    setLoading = () => {},
    onError = () => {},
    checkEntry = () => ok(null),
    isCurrent = () => true,
    distributionIdentity,
    audio = null,
    onCommit = () => {},
    titleFade = null,
    requireVisibleAssets = false,
    boundedPreparation = false,
  } = {}) {
    this.renderer = renderer;
    this.assets = assets;
    this.setLoadingUI = setLoading;
    this.onError = onError;
    this.checkEntry = checkEntry;
    this.isDistributionCurrent = ticket => !this.#destroyed && isCurrent(ticket);
    this.isCurrent = this.isDistributionCurrent;
    this.distributionIdentity = distributionIdentity;
    this.current = null;
    this.loading = false;
    this.sequence = 0;
    this.audio = audio;
    this.onCommit = onCommit;
    this.titleFade = titleFade;
    this.requireVisibleAssets = requireVisibleAssets;
    this.boundedPreparation = boundedPreparation;
    this.videos = new Set();
    this.dynamic = new Map();
    this.questField = null;
    this.input = new SceneInput(this);
    this.onAssetInvalidated = event => {
      const {detail} = event;
      this.audio?.invalidateAsset?.(detail);
      for (const preparation of this.#preparations) {
        if (preparation.homeLeaderPreparation?.imageRead?.completed.has(detail.path)) {
          preparation.assetFailure ??= {...fail("Home leader image changed during preparation"),
            scene:preparation.scene.scene, path:detail.path, code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
        for (const reference of preparation.plannedReferences) {
          const reads = preparation.models.get(reference)?.assetReads ?? preparation.audioReads?.get(reference);
          const listReads = reference === this.characterList?.templateReference ? preparation.initialCardReads : null;
          if (!reads?.completed?.has(detail.path) && !listReads?.completed?.has(detail.path)) continue;
          if (!preparation.requiredReferences.has(reference)) {
            preparation.stalePrefetch.set(reference, detail.path);
            continue;
          }
          preparation.assetFailure ??= {
            ...fail(reference + ": 準備中に素材が変更されました。"), scene:preparation.scene.scene,
            reference, path:detail.path, code:"SCENE_REQUIRED_ASSET_UNAVAILABLE",
          };
          break;
        }
      }
      const state = this.#previousDuringDraw === undefined ? this.current : this.#previousDuringDraw;
      this.#queueAssetRefresh(state, [detail.path]);
    };
    this.assets.assetEvents?.addEventListener("asset_invalidated", this.onAssetInvalidated);
    const {signal} = this.#animationLifecycle;
    const update = () => this.#updateAnimationForeground();
    globalThis.document?.addEventListener?.("visibilitychange", update, {signal});
    globalThis.window?.addEventListener?.("pagehide", () => {
      this.#pagePresent = false;
      update();
    }, {signal});
    globalThis.window?.addEventListener?.("pageshow", () => {
      this.#pagePresent = true;
      update();
    }, {signal});
  }

  #queueAssetRefresh(state, paths) {
    if (!state || state.disposed) return;
    if (this.#pendingInvalidations?.state === state) {
      for (const path of paths) this.#pendingInvalidations.paths.add(path);
      return;
    }
    const batch = {state, paths:new Set(paths)};
    this.#pendingInvalidations = batch;
    // The decoder publishing this notification may still be resolving a new resource.
    queueMicrotask(() => {
      if (this.#pendingInvalidations === batch) this.#pendingInvalidations = undefined;
      if (this.current !== state || state.disposed) return;
      try {
        this.refreshInvalidatedAssets(state, batch.paths);
        const invalidatedAudio = invalidateSceneAudio(state, batch.paths);
        for (const child of state.layers ?? []) invalidateSceneAudio(child, batch.paths);
        const desiredBgm = state.pendingBgmReference ?? state.bgmReference;
        if (invalidatedAudio.includes(desiredBgm)) {
          void this.switchBgm(desiredBgm.slice("bgm.".length)).then(result => {
            if (!result.ok && this.current === state && !["permission_pending", "Scene BGM request is stale"].includes(result.error))
              this.onError(result.error, result.code ?? "AUDIO_PLAYBACK_FAILED", result);
          }).catch(error => {
            if (this.current === state) this.onError(error.message, "AUDIO_PLAYBACK_FAILED");
          });
        }
      } catch (error) {
        this.onError(error.message, "SCENE_ASSET_LOAD_FAILED");
      }
    });
  }

  #animationForeground() { return this.#pagePresent && !globalThis.document?.hidden; }

  #updateAnimationForeground() {
    const state = this.current;
    if (!state || state.disposed) return;
    const foreground = this.#animationForeground();
    try {
      const now = performance.now();
      for (const layer of this.layers(state)) this.logic(layer, "animationForeground", foreground, now);
      if (foreground) this.refresh();
      else if (this.animationFrame != null) {
        cancelAnimationFrame(this.animationFrame);
        this.animationFrame = null;
      }
    } catch (error) {
      this.onError(error.message, "SCENE_ANIMATION_FAILED");
    }
  }

  refreshInvalidatedAssets(state, paths) {
    const usesInvalidatedAsset = reads => reads && [...reads.paths].some(path => paths.has(path));
    let changed = false;
    for (const layer of this.layers(state)) for (const model of layer.models.values()) {
      if (!usesInvalidatedAsset(model.assetReads)) continue;
      invalidateSceneModel(layer, model, this.renderer);
      changed = true;
    }
    for (const video of this.videos) {
      if (usesInvalidatedAsset(video.assetReads)) video.stop();
    }
    if (changed) this.refresh();
  }

  setLoading(value, overlay = true) {
    this.loading = value;
    this.cancelPointer();
    this.setLoadingUI(value && overlay);
  }

  command(state, method, ...args) { return JSON.parse(state.core.call(method, JSON.stringify(args))); }
  logic(state, method, ...args) {
    const result = this.command(state, method, ...args);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  sync(state, snapshot = this.logic(state, "snapshot")) {
    for (const [ref, model] of snapshot.models) {
      if (state.models.has(ref)) Object.assign(state.models.get(ref), model);
      else state.models.set(ref, {...model,states:new Map()});
    }
    const groups = new Map(snapshot.groups);
    state.groups = new Map(Object.keys(state.scene.scroll_groups ?? {}).map(name => [name, groups.get(name)]));
    state.overrides = new Map(Object.entries(snapshot.overrides));
    state.order = snapshot.order.map(ref => state.models.get(ref));
  }
  readiness(state, references) {
    return references.map(reference => {
      const reads = state.models.get(reference)?.assetReads ?? state.audioReads?.get(reference);
      const prepared = state.ready.has(reference);
      const completed = [...(reads?.completed ?? [])];
      const files = [...(reads?.paths ?? reads?.completed ?? [])];
      return [reference, files, completed, prepared];
    });
  }
  async validateCritical(scene, assets, {signal, overlays} = {}) {
    const prepared = await this.prepare(scene, null, {assets, criticalOnly: true, signal, overlays});
    if (!prepared.ok) return prepared;
    await this.dispose(prepared.value);
    return ok(null);
  }
  async prepare(scene, ticket, options = {}) {
    const root = await this.#prepareLayer(scene, ticket, options);
    if (!root.ok) return root;
    const state = root.value;
    state.overlayCatalogue = new Map((options.overlays ?? []).map(child => [child.scene, child]));
    if (scene.overlays?.some(name => !state.overlayCatalogue.has(name))) {
      await this.dispose(state);
      return fail("Overlay Scene dependencies are unavailable");
    }
    state.layers = [];
    return root;
  }
  #rebuildOverlayLayers(root) {
    const layers = [];
    const visit = parent => {
      for (const child of parent.overlayChildren ?? []) {
        child.layerIndex = layers.length + 1;
        layers.push(child);
        visit(child);
      }
    };
    visit(root);
    root.layers = layers;
  }
  async openOverlay(name, reference, current = () => true, onAction) {
    const root = this.current;
    const dynamic = typeof name === "object" && name !== null;
    const parent = reference === undefined ? (dynamic ? this.layers().at(-1) : root) : this.control(reference)?.state;
    if (!root || !parent || !this.isLayerCurrent(parent)) return fail("Overlay Scene parent unavailable");
    let scene;
    if (dynamic) {
      const decoded = await projectScene(rustCore(), JSON.stringify(name), name.scene,
        reference => root.assets.resolveSceneReference(reference, root.signal));
      if (!decoded.ok) return decoded;
      scene = decoded.value;
      if (scene.overlays?.some(child => !root.overlayCatalogue?.has(child)))
        return fail("Overlay Scene unavailable");
    } else {
      if (!parent.scene.overlays?.includes(name)) return fail("Overlay Scene is not registered");
      scene = root.overlayCatalogue?.get(name);
      if (!scene) return fail("Overlay Scene unavailable");
    }
    const children = parent.overlayChildren ??= [];
    if (children.some(child => child.scene.scene === scene.scene)) return ok(null);
    const prepared = await this.#prepareLayer(scene, null, {assets:root.assets, signal:root.signal, overlay:true});
    if (!prepared.ok) return prepared;
    const child = prepared.value;
    if (this.current !== root || !this.isLayerCurrent(parent) || !current()) {
      await this.dispose(child);
      return fail("Overlay Scene request expired");
    }
    if (children.some(existing => existing.scene.scene === scene.scene)) {
      await this.dispose(child);
      return ok(null);
    }
    this.cancelPointer();
    const order = parent.scene.overlays ?? [];
    const index = dynamic ? -1 : children.findIndex(existing =>
      existing.dynamicOverlay || order.indexOf(existing.scene.scene) > order.indexOf(scene.scene));
    child.dynamicOverlay = dynamic;
    if (dynamic) child.overlayAction = onAction;
    if (index === -1) children.push(child);
    else children.splice(index,0,child);
    this.#rebuildOverlayLayers(root);
    this.#preparations.delete(child);
    try { this.refresh(); }
    catch (error) {
      children.splice(children.indexOf(child),1);
      this.#rebuildOverlayLayers(root);
      await this.dispose(child);
      this.refresh();
      return fail(error.message);
    }
    return ok(null);
  }
  async closeOverlay(reference) {
    const root = this.current;
    const child = root?.layers?.at(-1);
    if (!child || (reference !== undefined && this.control(reference)?.state !== child))
      return fail("No foreground overlay Scene");
    const parent = this.layers().find(layer => layer.overlayChildren?.includes(child));
    if (!parent) return fail("Overlay Scene parent unavailable");
    this.cancelPointer();
    parent.overlayChildren.splice(parent.overlayChildren.indexOf(child),1);
    this.#rebuildOverlayLayers(root);
    try { this.refresh(); }
    catch (error) {
      parent.overlayChildren.push(child);
      this.#rebuildOverlayLayers(root);
      this.refresh();
      return fail(error.message);
    }
    await this.dispose(child);
    return ok(null);
  }
  async #prepareLayer(scene,ticket,{assets=this.assets,criticalOnly=false,bgm,signal,bindPreparation,overlay=false,initialVisible=false,timing}={}) {
    const state={scene,ticket,assets,signal,core:new (rustCore().SceneViewCore)(),models:new Map(),ready:new Set(),images:new Set(),animations:new Set(),audio:new Map(),disposed:false,groups:new Map(),overrides:new Map(),plannedReferences:new Set()};
    try {
      signal?.throwIfAborted();
      const selected = overlay ? ok(null) : this.selectBgm(scene, bgm);
      if (!selected.ok) {
        await this.dispose(state);
        return selected;
      }
      this.sync(state, this.logic(state, "initialize", scene));
      if (!overlay && scene.scene === "quest/quest_select" && this.readQuestRouteProgress && !criticalOnly) {
        const progress = await this.readQuestRouteProgress();
        signal?.throwIfAborted();
        if (!progress.ok) {
          await this.dispose(state);
          return progress;
        }
        state.questRouteProgress = progress.value;
      }
      bindPreparation?.(state.core);
      signal?.throwIfAborted();
      const planArguments = [scene, selected.value, criticalOnly, overlay || this.requireVisibleAssets || initialVisible];
      const plan = this.logic(state, "loadPlan", ...planArguments);
      state.plannedReferences = new Set(plan.loadOrder);
      state.requiredReferences = new Set(plan.required);
      if (!criticalOnly && selected.value !== null) state.requiredReferences.add(selected.value);
      state.fileReadQueue = sceneFileReadQueue(plan.declaredFiles ?? [], state.requiredReferences, timing);
      state.timing = timing;
      state.stalePrefetch = new Map();
      if (assets.assetEvents === this.assets.assetEvents) this.#preparations.add(state);
      if (plan.groupVisibility) state.groupVisibility = new Map(plan.groupVisibility);
      const startLoad = reference => {
        const model = state.models.get(reference);
        if (model) this.load(state, model);
        else prepareSceneAudio(state, reference, {previous:initialVisible ? this.current : undefined});
      };
      const prepareBgm = () => prepareSceneBgm(state, selected.value, plan.required.includes(selected.value), this.audio, signal);
      let bgmPreparation;
      for (const reference of plan.loadOrder) {
        if (!state.requiredReferences.has(reference)) continue;
        startLoad(reference);
        if (initialVisible && !criticalOnly && reference === selected.value)
          bgmPreparation = boundary(() => measureScenePhase(timing, "initial_bgm", prepareBgm, reference));
        if (this.boundedPreparation) {
          await (state.models.get(reference)?.pending ?? state.audio.get(reference));
          signal?.throwIfAborted();
          if (plan.required.includes(reference) && !state.ready.has(reference)) break;
        }
      }
      const homePreparation = initialVisible && scene.scene === "user/home" && this.prepareHomeLeader
        ? boundary(() => measureScenePhase(timing, "home_leader_prepare", () => this.prepareHomeLeader(state))) : null;
      for (const ref of plan.required) {
        await (state.models.get(ref)?.pending ?? state.audio.get(ref));
        signal?.throwIfAborted();
        if (!state.ready.has(ref)) break;
      }
      const readiness = this.logic(state, "loadPlan", ...planArguments, this.readiness(state, plan.required));
      if (!readiness.ready) {
        const ref = readiness.missing;
        const audioError = state.audioErrors?.get(ref);
        const model = state.models.get(ref);
        const detail = model?.error ?? audioError?.message ?? "resource unavailable";
        const kind = ref.slice(0, ref.indexOf("."));
        const audioPath = state.scene.assets[kind]?.[ref.slice(kind.length + 1)]?.file;
        const failure = model?.loadFailure;
        await this.dispose(state);
        return {...fail(ref + ": " + detail), scene:scene.scene, reference:ref,
          path:failure?.path ?? audioError?.assetPath ?? readiness.missingPath ?? audioPath,
          exception:failure?.exception ?? audioError,
          logContext:audioError ? {stage:"prepare_audio", data_type:kind, diagnostic:audioError.supportCode, ...audioError.logContext} : failure?.logContext,
          code:failure?.supportCode ?? audioError?.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
      }
      if (initialVisible && scene.scene === "user/unit/character_list" && this.characterList?.prepare) {
        const reference = this.characterList.templateReference;
        const {nodes} = buildSceneNodes(this, state, new Map([[reference, true]]));
        const reads = assets.trackAssetReads?.(signal, state.fileReadQueue, reference);
        state.initialCardReads = reads;
        try {
          await measureScenePhase(timing, "character_list_prepare", () =>
            this.characterList.prepare(state, nodes, reads?.signal ?? signal));
        } finally { reads?.finish(); }
      }
      if (homePreparation) {
        const result = await homePreparation;
        if (!result.ok) { await this.dispose(state); return result; }
      }
      if (!criticalOnly && selected.value !== null) {
        const attempt = bgmPreparation && await bgmPreparation;
        const prepared = attempt ? (attempt.ok ? attempt.value : attempt) : await prepareBgm();
        if (!prepared.ok) {
          await this.dispose(state);
          return prepared;
        }
      }
      if (!criticalOnly && !this.boundedPreparation && initialVisible) {
        const prefetch = this.logic(state, "loadPlan", scene, selected.value, false, false);
        state.prefetchAfterCommit = new Set([...prefetch.loadOrder, ...Object.keys(scene.assets.se ?? {}).map(name => `se.${name}`)]);
      } else if (!criticalOnly && !this.boundedPreparation) {
        for (const name of Object.keys(scene.assets.se ?? {})) {
          const reference = `se.${name}`;
          state.plannedReferences.add(reference);
          await prepareSceneAudio(state, reference);
          signal?.throwIfAborted();
        }
      }
      if (state.assetFailure) {
        await this.dispose(state);
        return state.assetFailure;
      }
      if (!this.boundedPreparation && !initialVisible) for (const reference of plan.loadOrder) {
        if (!state.requiredReferences.has(reference)) startLoad(reference);
      }
      return ok(state);
    }catch(error){await this.dispose(state);return fail(error.message);}
  }
  load(state, model, {retry = false, schedule = state.fileReadQueue} = {}) {
    if (retry && model.error) {
      model.error = null;
      model.loadFailure = null;
      model.pending = null;
    }
    return model.pending ??= Promise.resolve().then(() => {
      if (!state.disposed) return loadSceneModel(this, state, model, state.assets, schedule);
    });
  }
  buttonData(reference) {
    const control = this.control(reference);
    const model = control?.state.models.get(control.reference);
    if ((model?.kind === "button" || model?.kind === "background") &&
        this.renderer.nodes.some(node => node.ref === reference && node.interactive)) {
      return model.kind === "background" ? model.data.button : model.data;
    }
  }
  presentation(state) {
    const value = this.logic(state, "visibility");
    state.groupVisibility = new Map(value.groupVisibility);
    const visible = new Map(value.visible);
    for (const [name, progress] of Object.entries(state.questRouteProgress ?? {})) {
      if (progress.story_quest_unlocked === false || progress.stage_unlocked === false) {
        visible.set(`ui.button.${name}`, false);
      }
    }
    return visible;
  }
  refresh(pendingEffects) {
    const state=this.current;if(!state||state.disposed)return;
    const visible = this.presentation(state);
    const pointer = this.pointer;
    const pressedReference = pointer?.ref;
    const root = buildSceneNodes(this, state, visible, pressedReference, pendingEffects);
    const {nodes} = root;
    this.characterList?.frame(state, nodes);
    this.questPartyScene?.frame(state, nodes);
    let running = root.running;
    for (const [ref, item] of this.dynamic) {
      const layer = item.after === undefined ? Math.min(item.layer, nodes.length)
        : nodes.findIndex(node => node.ref === item.after) + 1;
      nodes.splice(layer, 0, {...item.node, ref});
    }
    if (this.questField) nodes.splice(this.questField.layer, 0, ...this.questField.nodes);
    for (const child of state.layers ?? []) {
      const prefix = `${child.layerIndex}/`;
      if (child.scene.overlay_options?.dim_below !== false) {
        if (!this.#dimImage) {
          this.#dimImage = new OffscreenCanvas(1, 1);
          const context = this.#dimImage.getContext("2d");
          context.fillStyle = "#fff";
          context.fillRect(0, 0, 1, 1);
        }
        nodes.push({ref:prefix+"overlay_dim",image:this.#dimImage,...renderGeometry("overlayDim"),interactive:false});
      }
      const effects = pendingEffects ? [] : undefined;
      const frame = buildSceneNodes(this, child, this.presentation(child),
        pressedReference?.startsWith(prefix) ? pressedReference.slice(prefix.length) : undefined, effects);
      running ||= frame.running;
      for (const node of frame.nodes) nodes.push({...node, ref:prefix + node.ref});
      if (effects) for (const reference of effects) pendingEffects.push({state:child, reference});
    }
    this.renderer.setNodes(nodes);
    if(running&&this.#animationForeground()&&!this.animationFrame)this.animationFrame=requestAnimationFrame(()=>{this.animationFrame=null;try{this.refresh();}catch(error){this.onError(error.message,"SCENE_ANIMATION_FAILED");}});
    if (pointer && pressedReference !== "start_game" && pressedReference !== "overlay_outside" &&
        !nodes.some(node => node.ref === pressedReference && node.interactive)) this.cancelPointer();
  }
  commit(state, _previous, drawCurrent) {
    const layers = this.layers(state);
    const failure = () => layers.find(layer => layer.assetFailure)?.assetFailure;
    if (failure()) return failure();
    if(state.disposed||this.renderer.lost)return fail("Scene is no longer drawable");
    const old=this.current,oldDynamic=this.dynamic,oldField=this.questField;
    const pendingEffects = [];
    this.cancelPointer();this.current=state;this.dynamic=new Map(state.initialDynamic);this.questField=state.questField ?? null;
    this.#previousDuringDraw = old;
    try {
      for (const layer of layers) {
        if (layer.stalePrefetch?.size) {
          for (const [reference, path] of layer.stalePrefetch) {
            const model = layer.models.get(reference);
            if (model) invalidateSceneModel(layer, model, this.renderer);
            else invalidateSceneAudio(layer, new Set([path]), reference);
          }
          layer.stalePrefetch.clear();
        }
        if (!this.#animationForeground()) this.logic(layer, "animationForeground", false, performance.now());
      }
      this.refresh(pendingEffects);
      if (drawCurrent && !drawCurrent()) throw new Error("Scene準備要求が失効しました");
      if (failure()) throw new Error(failure().error);
    } catch (error) {
      this.current = old;
      this.dynamic = oldDynamic;
      this.questField = oldField;
      try {
        if (old) this.refresh();
        else this.renderer.setNodes([]);
      } catch (restoreError) {
        return fail(`${error.message}\n画面の復元にも失敗しました: ${restoreError.message}`);
      }
      return failure() ?? fail(error.message);
    } finally {
      this.#previousDuringDraw = undefined;
    }
    for (const layer of layers) {
      this.#preparations.delete(layer);
      if (layer.stalePrefetch?.size) this.#queueAssetRefresh(state, layer.stalePrefetch.values());
    }
    if (state.scene.scene === "loading") state.firstDrawAt = performance.now();
    for(const video of [...this.videos])video.stop();this.videos.clear();state.initialDynamic = null;
    old?.bgmRequest?.abort();
    this.#titleFadeAnimation?.cancel();
    // Black overlay alpha = 1 - clamp(elapsed / duration, 0, 1).
    this.#titleFadeAnimation = state.scene.scene === "title"
      ? this.titleFade?.animate?.([{opacity:1}, {opacity:0}], {duration:TITLE_FADE_IN_DURATION_MS, easing:"linear"})
      : undefined;
    activateSceneAudio(this, state, pendingEffects.filter(effect => typeof effect === "string"));
    for (const effect of pendingEffects) if (typeof effect !== "string") this.playAudio(effect.state, effect.reference, "se");
    this.characterList?.commitPreparation?.(state);
    this.onCommit(state.scene.scene);
    state.timing = null;
    state.fileReadQueue?.finishTiming();
    for (const reference of state.prefetchAfterCommit ?? []) {
      if (state.requiredReferences.has(reference)) continue;
      state.plannedReferences.add(reference);
      const model = state.models.get(reference);
      if (model) this.load(state, model);
      else prepareSceneAudio(state, reference);
    }
    state.prefetchAfterCommit = null;
    if(old)this.dispose(old);
    for (const model of state.models.values()) {
      if (model.error) this.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED",
        {...model.loadFailure, reference:model.ref, scene:state.scene.scene});
    }
    return ok(null);
  }
  async dispose(state) {
    this.#preparations.delete(state);
    if(state.disposed)return;
    state.disposed=true;state.core.free();
    const children = (state.layers ?? []).map(child => this.dispose(child));
    try {
      state.preparedBgm?.dispose();
      state.disposeInitialDynamic?.();
      state.initialCardReads?.cancel();
      this.characterList?.disposePreparation?.(state);
      disposeSceneVisuals(state, this.renderer);
      disposeSceneAudio(state);
    } finally {
      state.fileReadQueue?.dispose?.();
      for (const queue of state.toggleReadQueues ?? []) queue.dispose();
      state.toggleReadQueues?.clear();
    }
    await Promise.all(children);
  }
  applyEvents(events, reference) {
    const control = reference === undefined ? {state:this.current} : this.control(reference);
    const state=control?.state;if(!state)return fail("No active Scene");
    const result=reference===undefined ? this.command(state,"events",events) : this.command(state,"buttonEvents",control.reference);
    if(!result.ok)return result;
    this.sync(state);this.refresh();return ok(null);
  }
  setQuestField(state, layer, nodes) {
    if (!state || state !== this.current || state.disposed) return fail("Questの描画先が更新されました。");
    if (!Number.isSafeInteger(layer) || layer < 0 || !Array.isArray(nodes)) return fail("Questの描画レイヤーが不正です。");
    const previous = this.questField;
    this.questField = {layer, nodes};
    try {
      this.refresh();
      return ok(null);
    } catch (error) {
      this.questField = previous;
      this.refresh();
      return fail(error.message);
    }
  }
  async toggle(ref, activationCurrent = () => true) {
    const control = this.control(ref);
    const state = control?.state;
    ref = control?.reference;
    const current = () => this.isLayerCurrent(state) && !this.loading && activationCurrent();
    if (!state?.models.has(ref) || !current() || this.toggleBusy) return fail("Toggle unavailable");
    this.toggleBusy=true;
    let schedule;
    const pendingLoads = [];
    try{
      const plan = this.command(state,"togglePlan",ref,state.scene);
      if (!plan.ok) return plan;
      const {required, declaredFiles} = plan.value;
      schedule = sceneFileReadQueue(declaredFiles, new Set(required));
      state.toggleReadQueues ??= new Set();
      state.toggleReadQueues.add(schedule);
      const loads = required.map(reference => {
        const child = state.models.get(reference);
        const pending = child ? this.load(state, child, {retry:true, schedule})
          : prepareSceneAudio(state, reference, {retry:true, schedule});
        pendingLoads.push(pending);
        return {reference, child, pending};
      });
      for (const {reference, child, pending} of loads) {
        await pending;
        if (!current()) return fail("Stale toggle activation");
        if (child?.error) return {...fail(reference + ": " + child.error), code:"SCENE_ASSET_LOAD_FAILED",
          ...child.loadFailure, reference, scene:state.scene.scene};
        if (!child && !state.ready.has(reference)) {
          const error = state.audioErrors?.get(reference);
          return {...fail(reference + ": " + (error?.message ?? "resource unavailable")),
            code:error?.supportCode ?? "SCENE_ASSET_LOAD_FAILED", exception:error,
            path:error?.assetPath ?? state.scene.assets.se[reference.slice("se.".length)]?.file,
            reference, scene:state.scene.scene};
        }
      }
      if (!current()) return fail("Stale toggle activation");
      const changed=this.command(state,"toggle",ref,this.readiness(state,required));if(!changed.ok)return changed;
      if(changed.value?.ready===false){
        const {missing:reference,missingPath:path}=changed.value;
        const child=state.models.get(reference);
        if(child)invalidateSceneModel(state,child,this.renderer);
        else invalidateSceneAudioReference(state, reference);
        return {...fail(reference + ": resource unavailable"), code:"SCENE_ASSET_LOAD_FAILED",
          reference,path,scene:state.scene.scene};
      }
      this.sync(state);this.cancelPointer();this.refresh();return changed;
    }finally{
      if (schedule) {
        // Other required resources may still finish after a failed activation.
        void Promise.allSettled(pendingLoads).then(() => {
          state.toggleReadQueues.delete(schedule);
          schedule.dispose();
        });
      }
      this.toggleBusy=false;
    }
  }
  scroll(group,x,y,layerIndex=0) {
    const state=this.layers()[layerIndex];if(!state)return fail("Invalid scroll request");
    const result=this.command(state,"scroll",group,x,y);if(!result.ok)return result;
    this.sync(state);this.cancelPointer();this.refresh();return result;
  }
  setButtonEnabled(reference, enabled) {
    const control=this.control(reference);if(!control)return fail("Invalid button enable request");
    const result=this.command(control.state,"enable",control.reference,enabled);if(!result.ok)return result;
    this.sync(control.state);
    if(!enabled&&this.pointer?.ref===reference)this.cancelPointer();
    this.refresh();return result;
  }
  get pointer() { return this.input.pointer; }
  cancelPointer() { this.input.cancel(); }

  selectBgm(scene, name) {
    return JSON.parse(rustCore().select_scene_bgm(JSON.stringify(scene.assets.bgm), name));
  }

  switchBgm(name, signal) {
    return switchSceneBgm(this, name, signal);
  }

  playAudio(state, reference, kind) {
    return playSceneAudio(this, state, reference, kind);
  }

  playVideo(file, placement, layer, options = {}) {
    return playSceneVideo(this, file, placement, layer, options);
  }
  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.loading) this.setLoadingUI(false);
    this.#animationLifecycle.abort();
    this.#titleFadeAnimation?.cancel();
    this.assets.assetEvents?.removeEventListener("asset_invalidated", this.onAssetInvalidated);
    if (this.animationFrame != null) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
    for (const video of [...this.videos]) video.stop();
    this.videos.clear();
    this.dynamic.clear();
    this.questField = null;
    this.characterList?.dispose();
    this.questPartyScene?.dispose();
    this.input.destroy();
    for (const state of this.#preparations) this.dispose(state);
    if (this.current) this.dispose(this.current);
    this.current = null;
    if (this.#dimImage) this.renderer.release(this.#dimImage);
    this.renderer.destroy();
  }
}
