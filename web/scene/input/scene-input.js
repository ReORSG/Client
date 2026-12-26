import {rustCore} from "../../shared/rust-core.js";
import {renderGeometry} from "../../graphics/scene-geometry.js";
import {reportError} from "../../shared/error-log.js";

export class SceneInput {
  #core = new (rustCore().SceneInputCore)();
  policy(method,...args) {
    const result=JSON.parse(this.#core.call(method,JSON.stringify(args)));
    if(!result.ok)throw new Error(result.error);
    return result.value;
  }
  get pointer(){return this.#core?this.policy("pointer"):null;}

  constructor(view) {
    this.view = view;
    this.canvas = view.renderer.canvas;
    this.pressedState = null;
    this.listeners = new Map();
    this.listen("contextmenu", event => this.suppressImageOperation(event));
    this.listen("dragstart", event => this.suppressImageOperation(event));
    this.listen("pointerdown", event => this.press(event));
    this.listen("pointermove", event => this.move(event));
    this.listen("pointerup", event => this.release(event));
    this.listen("pointerleave", event => {
      if (this.policy("matches", event.pointerId) && !this.canvas.hasPointerCapture?.(event.pointerId)) this.cancel();
    });
    this.listen("wheel", event => this.wheel(event));
    this.listen("webglcontextlost", () => this.cancel());
    for (const type of ["pointercancel", "lostpointercapture"]) {
      this.listen(type, event => {
        if (this.policy("matches",event.pointerId)) this.cancel();
      });
    }
    const textLayer = view.renderer.textSelection?.layer;
    if (textLayer) {
      this.textListeners = new AbortController();
      const {signal} = this.textListeners;
      textLayer.addEventListener("pointerdown", event => this.press(event, true), {signal});
      textLayer.addEventListener("pointermove", event => this.move(event), {signal});
      textLayer.addEventListener("pointerup", event => this.release(event), {signal});
      textLayer.addEventListener("wheel", event => this.wheel(event), {signal, passive:false});
      for (const type of ["pointercancel", "contextmenu", "dragstart"])
        textLayer.addEventListener(type, () => { if (this.textPress) this.cancel(); }, {signal});
      textLayer.ownerDocument.addEventListener("selectionchange", () => {
        if (this.textPress && this.hasTextSelection()) this.cancel();
      }, {signal});
    }
  }

  hasTextSelection() {
    const layer = this.view.renderer.textSelection?.layer;
    const selection = layer?.ownerDocument.getSelection();
    return Boolean(selection && !selection.isCollapsed && layer.contains(selection.anchorNode));
  }

  listen(type, handler) {
    this.canvas.addEventListener(type, handler);
    this.listeners.set(type, handler);
  }

  suppressImageOperation(event) {
    const renderer = this.view.renderer;
    const node = renderer.nodes?.findLast(item => renderer.hit(item, event.clientX, event.clientY));
    if (node?.image && !node.sceneText) event.preventDefault();
  }

  press(event, textPress = false) {
    const view = this.view;
    if (view.current?.scene?.scene === "loading") return;
    if (!this.policy("available",Boolean(view.loading || view.toggleBusy || view.renderer.lost),event.button)) return;
    try {
      if (view.renderer.preparePointerDown?.() === false) return;
    } catch (error) {
      view.onError(error.message, "GRAPHICS_DRAW_FAILED");
      return;
    }
    try {
      view.audio?.unlock().catch(error => view.onError(error.message, "AUDIO_PLAYBACK_FAILED"));
    } catch (error) {
      view.onError(error.message, "AUDIO_PLAYBACK_FAILED");
    }
    const hits = this.buttonHits(event);
    const background = hits.length === 0 && this.onTitleBackground(event);
    if (!this.policy("press",event.pointerId,hits.map(node=>[node.ref,Boolean(node.interactive)]),background)) {
      const scene = view.current?.scene?.scene;
      const controls = hits.filter(node => node.button);
      const enabled = controls.filter(node => node.interactive);
      if (scene === "user/home" && controls.length && enabled.length !== 1) {
        reportError("SCENE_INPUT_REJECTED", {
          component:"scene", operation:"press_control",
          detail:{scene, reference:controls[0].ref, count:controls.length,
            diagnostic:enabled.length > 1 ? "overlapping_scene_controls" : "scene_control_unavailable"},
        });
      }
      return;
    }
    this.pressedState = view.current;
    this.pressedLayout = view.renderer.pointerLayoutRevision;
    this.textPress = textPress;
    try {
      if (!textPress) this.canvas.setPointerCapture?.(event.pointerId);
    } catch (error) {
      this.releaseCapture(this.policy("cancel"), false);
      if (error.name !== "NotFoundError") view.onError(error.message, "SCENE_ACTION_FAILED");
      return;
    }
    try {
      view.refresh();
    } catch (error) {
      this.releaseCapture(this.policy("cancel"), false);
      view.onError(error.message, "GRAPHICS_DRAW_FAILED");
    }
  }

  buttonHits(event) {
    const renderer = this.view.renderer;
    const top = this.view.layers?.().at(-1);
    if (top?.layerIndex && this.overlayOutside(event))
      return [{ref:"overlay_outside",interactive:true}];
    const hits = renderer.hitButtons ? renderer.hitButtons(event.clientX, event.clientY)
      : renderer.nodes.filter(node => (node.button || node.interactive) && renderer.hit(node, event.clientX, event.clientY));
    if (top?.layerIndex) return hits.filter(node => node.ref?.startsWith(top.layerIndex + "/"));
    if (hits.some(node => node.ref !== "home_leader" && node.ref !== "background.main"))
      return hits.filter(node => node.ref !== "home_leader");
    if (hits.some(node => node.ref === "home_leader"))
      return hits.filter(node => node.ref !== "background.main");
    return hits;
  }

  overlayOutside(event) {
    const top = this.view.layers?.().at(-1);
    if (!top?.layerIndex || !top.scene.overlay_options?.close_on_outside_tap) return false;
    const renderer = this.view.renderer;
    const origin = renderer.pointerOrigin();
    return origin !== null && renderGeometry("overlayOutside",top.scene.overlay_options,renderer.view,origin,event.clientX,event.clientY);
  }

  onTitleBackground(event) {
    if (this.view.current?.scene?.scene !== "title" || this.view.layers?.().at(-1)?.layerIndex) return false;
    const document = this.canvas.ownerDocument;
    if (document) {
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (target !== this.canvas && !this.view.renderer.textSelection?.layer.contains(target)) return false;
    }
    return this.view.renderer.hitViewport?.(event.clientX, event.clientY) === true;
  }

  isInside(event, reference) {
    if (reference === "overlay_outside") return this.overlayOutside(event);
    if (reference === "home_leader")
      return this.buttonHits(event).some(node => node.ref === reference && node.interactive);
    if (reference === "start_game")
      return this.onTitleBackground(event) && this.buttonHits(event).length === 0;
    if (/^(?:[1-9]\d*\/)?background\.main$/.test(reference)) {
      const hits = this.buttonHits(event);
      const layer = ref => Number(/^[1-9]\d*(?=\/)/.exec(ref)?.[0] ?? 0);
      const own = layer(reference);
      const relevant = hits.filter(hit => layer(hit.ref) >= own);
      return relevant.length === 1 && relevant[0].ref === reference && relevant[0].interactive;
    }
    const renderer = this.view.renderer;
    const node = renderer.nodes.find(node => node.ref === reference);
    return node?.interactive && renderer.hit(node, event.clientX, event.clientY);
  }

  move(event) {
    const reference = this.policy("referenceFor", event.pointerId);
    if (reference === null) return;
    const current = this.pressedState === this.view.current;
    const cancelled = this.policy("move", event.pointerId, current, current && reference !== "overlay_outside" && this.stayedInside(event, reference));
    if (cancelled) this.releaseCapture(cancelled);
  }

  stayedInside(event, reference) {
    const renderer = this.view.renderer;
    if (this.pressedLayout !== renderer.pointerLayoutRevision ||
        renderer.pointerLayoutCurrent?.() === false) return false;
    if (reference !== "start_game" && reference !== "overlay_outside" && reference !== "home_leader" && !/^(?:[1-9]\d*\/)?background\.main$/.test(reference) && renderer.hitPath) {
      const node = renderer.nodes.find(node => node.ref === reference);
      return Boolean(node?.interactive && renderer.hitPath(node, [event, ...(event.getCoalescedEvents?.() ?? [])]));
    }
    if (!this.isInside(event, reference)) return false;
    return (event.getCoalescedEvents?.() ?? []).every(sample => this.isInside(sample, reference));
  }

  release(event) {
    const reference = this.policy("referenceFor", event.pointerId);
    if (reference === null) return;
    if (this.textPress && this.hasTextSelection()) { this.cancel(); return; }
    const view = this.view;
    const current = this.pressedState === view.current;
    const released=this.policy("release",event.pointerId,Boolean(view.loading || view.toggleBusy || view.renderer.lost),
      current,current && this.stayedInside(event, reference));
    if(!released)return;
    const {pointer,valid}=released;
    const origin = this.pressedState;
    if (!this.releaseCapture(pointer) || !valid || !origin || view.current !== origin) return;
    const activationId = ++view.sequence;
    const report = (error, code = "SCENE_ACTION_FAILED", detail) => {
      if (this.#core && view.current === origin) view.onError(error, code, {
        ...detail, reference:pointer.ref, scene:detail?.scene ?? origin.scene?.scene,
        logContext:{stage:"activate_scene_control", origin_scene:origin.scene?.scene, ...detail?.logContext},
      });
    };
    const playEffect = () => {
      if (view.current !== origin) return;
      const control = view.control?.(pointer.ref) ?? {state:origin, reference:pointer.ref};
      if (!control.state.models.has(control.reference)) return;
      try {
        const effect = view.logic(control.state, "effectReference", control.reference);
        if (effect) view.playAudio(control.state, effect, "se");
      }
      catch (error) { report(error.message, "AUDIO_PLAYBACK_FAILED"); }
    };
    try {
      if (view.questPartyScene?.activate(pointer.ref)) return;
      const action = view.activate?.(pointer.ref, activationId, playEffect);
      Promise.resolve(action).then(result => {
        if (result && !result.ok) report(result.error, result.code, result);
      }, error => report(error.message, undefined, {exception:error}));
    } catch (error) {
      report(error.message, undefined, {exception:error});
    }
  }

  wheel(event) {
    const view = this.view;
    if (view.loading || !view.current || view.current.scene?.scene === "loading" ||
        !view.renderer.view ||
        view.renderer.pointerLayoutCurrent() === false) return;
    const viewport = view.renderer.view;
    const origin = view.renderer.pointerOrigin();
    if (!origin) return;
    const layers = view.layers?.() ?? [view.current];
    for (const state of layers.slice(-1)) {
      const models = state.order.filter(model => model.group && model.states.size);
      const displays = view.logic(state, "spriteNodes", models.map(model => [model.ref, model.matrix]), null);
      const content = models.flatMap((model, index) => {
        const {sprite, node} = displays[index];
        const geometry = model.states.get(sprite.key)?.geometry;
        return geometry ? [[model.group, node.matrix, [geometry.width, geometry.height]]] : [];
      });
      for (const node of view.renderer.nodes) {
        const prefix = state.layerIndex ? `${state.layerIndex}/` : null;
        const ref = prefix ? node.ref?.startsWith(prefix) && node.ref.slice(prefix.length) : node.ref;
        const model = ref && state.models.get(ref);
        if (model?.group && model.animation && node.geometry) {
          content.push([model.group, node.matrix, [node.geometry.width, node.geometry.height]]);
        }
      }
      const target = renderGeometry("wheel", viewport, origin,
        event.clientX,event.clientY,event.deltaX,event.deltaY,
        [...state.groups],Object.fromEntries(state.groupVisibility),event.deltaMode,event.shiftKey,content);
      if (!target) continue;
      event.preventDefault();
      const group = state.groups.get(target.name);
      if (group.x !== target.x || group.y !== target.y) {
        if (state.layerIndex) view.scroll(target.name, target.x, target.y, state.layerIndex);
        else view.scroll(target.name, target.x, target.y);
      }
      return;
    }
  }

  cancel() {
    const pointer = this.#core?this.policy("cancel"):null;
    this.releaseCapture(pointer);
  }

  releaseCapture(pointer, redraw = true) {
    this.textPress = false;
    this.pressedState = null;
    this.pressedLayout = undefined;
    if (pointer && this.canvas.hasPointerCapture?.(pointer.id)) {
      try {
        this.canvas.releasePointerCapture(pointer.id);
      } catch (error) {
        // The browser can retire the pointer before explicit capture release.
        if (error.name !== "NotFoundError") {
          this.view.onError(error.message, "SCENE_ACTION_FAILED");
          return false;
        }
      }
    }
    if (redraw && pointer && this.view.current) {
      try { this.view.refresh(); }
      catch (error) {
        this.view.onError(error.message, "GRAPHICS_DRAW_FAILED");
        return false;
      }
    }
    return true;
  }

  destroy() {
    this.cancel();
    this.textListeners?.abort();
    for (const [type, handler] of this.listeners) {
      this.canvas.removeEventListener(type, handler);
    }
    this.listeners.clear();
    this.#core?.free();this.#core=null;
  }
}
