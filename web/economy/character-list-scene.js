import {imageGeometry, renderGeometry} from "../graphics/scene-geometry.js";
import {rasterizeSceneLabel} from "../scene/rendering/scene-text.js";
import {boundary} from "../shared/io.js";

export const CHARACTER_LIST_SCENE = "user/unit/character_list";
const FRAME = "ui.image.card_frame";
const MARKS = ["leader", "helper", "lock", "quest_setting", "guild_setting", "arena_setting",
  "is_follower", "follower_count_1", "follower_count_2"];
const templates = new Set([FRAME, ...MARKS.map(mark => `ui.image.${mark}`)]);
const HOLD_MS = 1_000;

function translated(node, x, y, ref, clip = node.clip) {
  const matrix = [...node.matrix];
  // A card's marker offset is its authored position minus the authored frame position.
  // Translating both by the same grid displacement preserves that relative offset.
  matrix[4] += x;
  matrix[5] += y;
  return {...node, matrix, clip, ref, button:false, interactive:false};
}

function fittedImage(image, frame, height = frame.geometry.height) {
  const geometry = imageGeometry(image, {});
  // Uniform scale = the smaller ratio of available width and height to image dimensions.
  const scale = Math.min(frame.geometry.width / geometry.width, height / geometry.height);
  const matrix = frame.matrix.map((value, index) => index < 4 ? value * scale : value);
  return {image, geometry, matrix, scale, clip:frame.clip, interactive:false, button:false};
}

export function createCharacterListScene(view, {readCard, readNames, readFallback, select, showError,
  now = () => performance.now(), schedule = setTimeout, unschedule = clearTimeout}) {
  const renderer = view.renderer;
  const canvas = renderer.canvas;
  const listeners = new AbortController();
  let state, records = [], names = new Map(), offset = 0, targets = [], area, press, fallback;
  const images = new Map();
  const labels = new Map();
  let namesRequest;

  const current = () => state && view.current === state && !state.disposed && !view.loading &&
    !view.layers().at(-1)?.layerIndex && !renderer.lost;
  const releaseImage = image => { if (image) { renderer.release(image); image.close?.(); } };
  function cancel() {
    const operation = press;
    press = undefined;
    if (!operation) return;
    unschedule(operation.timer);
    if (canvas.hasPointerCapture?.(operation.id)) {
      try { canvas.releasePointerCapture(operation.id); }
      catch (error) { if (error.name !== "NotFoundError") view.onError(error.message, "SCENE_ACTION_FAILED"); }
    }
  }
  function clear() {
    cancel();
    namesRequest = null;
    for (const item of images.values()) { item.abort.abort(); item.lease?.release(); }
    for (const item of labels.values()) renderer.release(item.image);
    images.clear(); labels.clear(); names.clear();
    releaseImage(fallback); fallback = null;
    state = null; records = []; targets = []; area = null;
  }
  function refresh() {
    if (!state || view.current !== state || state.disposed) return;
    try { view.refresh(); }
    catch (error) { view.onError(error.message, "GRAPHICS_DRAW_FAILED", {exception:error, scene:CHARACTER_LIST_SCENE}); }
  }
  async function loadNames(active) {
    const result = await boundary(readNames);
    if (state !== active || namesRequest !== active) return;
    if (result.ok && result.value.ok) names = new Map(result.value.value.map(row => [row.character_id, row.name]));
    refresh();
  }
  async function loadFallback(active) {
    const result = await boundary(readFallback);
    const image = result.ok && result.value.ok ? result.value.value : null;
    if (state !== active) { image?.close?.(); return; }
    fallback = image;
    refresh();
  }
  function setRecords(rows) {
    const active = view.current;
    if (active?.scene.scene !== CHARACTER_LIST_SCENE) return;
    if (state !== active) {
      clear(); state = active;
      namesRequest = active;
      void loadNames(active); void loadFallback(active);
    }
    cancel(); records = rows; refresh();
  }
  function imageFor(row, key) {
    if (!images.has(key)) {
      const item = {abort:new AbortController(), lease:null};
      images.set(key, item);
      void boundary(() => readCard(row.character_id, row.limit_break, item.abort.signal)).then(result => {
        const lease = result.ok ? result.value : null;
        if (images.get(key) !== item || item.abort.signal.aborted) { lease?.release(); return; }
        item.lease = lease;
        refresh();
      });
    }
    return images.get(key).lease?.image ?? fallback;
  }
  function labelFor(text) {
    if (!labels.has(text)) {
      const style = getComputedStyle(canvas.ownerDocument.body);
      labels.set(text, rasterizeSceneLabel({text, font_size:parseFloat(style.fontSize), color:style.color}, 0));
    }
    return labels.get(text).image;
  }
  function prune(visiblePortraits, visibleLabels) {
    for (const [key, item] of images) if (!visiblePortraits.has(key)) {
      item.abort.abort(); item.lease?.release(); images.delete(key);
    }
    for (const [text, item] of labels) if (!visibleLabels.has(text)) {
      renderer.release(item.image); labels.delete(text);
    }
  }
  function frame(active, nodes) {
    if (active.scene.scene !== CHARACTER_LIST_SCENE) return;
    const authored = new Map(nodes.filter(node => templates.has(node.ref)).map(node => [node.ref, node]));
    const layer = nodes.findIndex(node => node.ref === FRAME);
    for (let index = nodes.length - 1; index >= 0; index--) if (templates.has(nodes[index].ref)) nodes.splice(index, 1);
    targets = []; area = null;
    const template = authored.get(FRAME);
    if (active !== state || !template?.clip) return;
    const clip = template.clip;
    area = {matrix:[1,0,0,1,clip.x + clip.width / 2,clip.y + clip.height / 2], geometry:clip, clip};
    const layout = renderGeometry("characterListLayout", {matrix:template.matrix,
      geometry:template.geometry, clip}, records.length, offset);
    offset = layout.offset;
    const cards = [], visiblePortraits = new Set(), visibleLabels = new Set();
    for (const [index, x, y] of layout.cards) {
      const row = records[index];
      const ref = `owned-card-${row.owned_instance_id}`;
      const card = translated(template, x, y, ref);
      cards.push(card); targets.push({node:card, row});
      const portraitKey = `${row.character_id}:${row.limit_break}`;
      visiblePortraits.add(portraitKey);
      const text = String(row.display_value === undefined ? names.get(row.character_id) ?? `ID ${row.character_id}` : row.display_value ?? "—");
      visibleLabels.add(text);
      const label = labelFor(text);
      const portrait = imageFor(row, portraitKey);
      const labelNode = fittedImage(label, card, label.height);
      // Reserve the rendered label height at the bottom of the frame for the selected display value.
      const labelHeight = labelNode.geometry.height * labelNode.scale;
      if (portrait) {
        const portraitNode = fittedImage(portrait, card, Math.max(card.geometry.height - labelHeight, 0));
        portraitNode.matrix[4] += labelHeight * card.matrix[2] / 2;
        portraitNode.matrix[5] += labelHeight * card.matrix[3] / 2;
        cards.push({...portraitNode, ref:ref+"-portrait"});
      }
      labelNode.matrix[4] -= (card.geometry.height - labelHeight) * card.matrix[2] / 2;
      labelNode.matrix[5] -= (card.geometry.height - labelHeight) * card.matrix[3] / 2;
      cards.push({...labelNode, ref:ref+"-label"});
      for (const mark of MARKS) {
        const source = authored.get(`ui.image.${mark}`);
        if (row.card_marks?.[mark] === true && source) cards.push(translated(source, x, y, ref+"-"+mark, clip));
      }
    }
    prune(visiblePortraits, visibleLabels);
    nodes.splice(layer, 0, ...cards);
  }
  function inArea(event) { return current() && area && renderer.hit(area, event.clientX, event.clientY); }
  function hitCard(event) { return targets.find(({node}) => renderer.hit(node, event.clientX, event.clientY)); }
  function confirm(operation) {
    if (press !== operation || !current() || renderer.pointerLayoutRevision !== operation.layout ||
        !operation.target || hitCard(operation)?.row !== operation.target.row) { cancel(); return; }
    const remaining = HOLD_MS - (now() - operation.startedAt);
    if (remaining > 0) { operation.timer = schedule(() => confirm(operation), Math.ceil(remaining)); return; }
    const {owned_instance_id, character_id} = operation.target.row;
    operation.target = null;
    void boundary(() => select({owned_instance_id, character_id})).then(result => {
      if (!result.ok && current()) showError(result.error, "キャラクター詳細を開けませんでした。", "UNIT_DETAIL_OPEN_FAILED");
    });
  }
  const listen = (type, callback) => canvas.addEventListener(type, callback, {capture:true, passive:false, signal:listeners.signal});
  function consume(event) { event.preventDefault(); event.stopImmediatePropagation(); }
  listen("pointerdown", event => {
    if (current() && renderer.preparePointerDown?.() === false) return;
    if (event.button !== 0 || press || !inArea(event)) return;
    consume(event);
    const operation = {id:event.pointerId, startedAt:now(), clientX:event.clientX, clientY:event.clientY,
      layout:renderer.pointerLayoutRevision, target:hitCard(event), scrolling:false};
    press = operation;
    try { canvas.setPointerCapture?.(event.pointerId); }
    catch (error) { cancel(); if (error.name !== "NotFoundError") throw error; return; }
    if (operation.target) confirm(operation);
  });
  listen("pointermove", event => {
    if (press?.id !== event.pointerId) return;
    consume(event);
    if (!current() || renderer.pointerLayoutRevision !== press.layout) { cancel(); return; }
    for (const sample of [...(event.getCoalescedEvents?.() ?? []), event]) {
      const dy = sample.clientY - press.clientY;
      const dx = sample.clientX - press.clientX;
      if (event.pointerType === "touch" && (press.scrolling || dy !== 0 && Math.abs(dy) >= Math.abs(dx))) {
        unschedule(press.timer); press.target = null; press.scrolling = true;
        // Upward finger motion increases the logical scroll offset by the inverse viewport scale.
        offset -= dy / renderer.view.scale;
      } else if (press.target && hitCard(sample)?.row !== press.target.row) {
        unschedule(press.timer); press.target = null;
      }
      press.clientX = sample.clientX; press.clientY = sample.clientY;
    }
    if (press.scrolling) refresh();
  });
  listen("pointerup", event => {
    if (press?.id !== event.pointerId) return;
    consume(event); press.clientX = event.clientX; press.clientY = event.clientY;
    if (press.target && now() - press.startedAt >= HOLD_MS) confirm(press);
    cancel();
  });
  for (const type of ["pointercancel", "lostpointercapture", "pointerleave"]) listen(type, event => {
    if (press?.id === event.pointerId) { consume(event); cancel(); }
  });
  listen("wheel", event => {
    if (!inArea(event)) return;
    consume(event); cancel();
    offset += renderGeometry("characterListWheel", event.deltaX, event.deltaY, event.deltaMode);
    refresh();
  });
  canvas.ownerDocument.addEventListener("visibilitychange", () => { if (canvas.ownerDocument.hidden) cancel(); }, {signal:listeners.signal});
  return {frame, setRecords, get offset() { return offset; }, setOffset(value) { offset = value; refresh(); },
    clear, dispose() { clear(); listeners.abort(); }};
}
