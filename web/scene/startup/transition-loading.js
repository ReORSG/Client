import {offlineTransaction} from "../../data/storage/offline-store.js";

const FRAME_SIZE = 144;
const COLUMNS = 4;
const ROWS = 2;
const FRAMES_PER_SECOND = 12;
const MILLISECONDS_PER_SECOND = 1000;

export function installTransitionLoading(assets, wasm, {trial}) {
  const overlay = document.querySelector("#loading");
  let request;
  let image;
  let frame;
  let canvas;

  function clearSprite() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    image?.close();
    image = undefined;
    canvas?.remove();
    canvas = undefined;
  }

  function showFallback(current) {
    if (request !== current) return;
    clearSprite();
    overlay.setAttribute("data-fallback", "");
  }

  async function prepareSprite(current, started) {
    const name = await offlineTransaction(state => {
      if (state === undefined) return {answer:null};
      const result = JSON.parse(wasm.offline_loading_sprite(JSON.stringify(state)));
      return {answer:result.ok ? result.value.filename : null};
    }, false, {existingOnly:true});
    if (!name || request !== current) return false;
    const decoded = await assets.imageByOriginalName(name, {signal:current.signal});
    if (!decoded) return false;
    if (request !== current || decoded.width !== FRAME_SIZE * COLUMNS || decoded.height !== FRAME_SIZE * ROWS) {
      decoded.close();
      return false;
    }
    image = decoded;
    canvas = overlay.ownerDocument.createElement("canvas");
    canvas.width = canvas.height = FRAME_SIZE;
    canvas.setAttribute("aria-hidden", "true");
    const context = canvas.getContext("2d");
    if (!context) return false;
    overlay.prepend(canvas);
    let previousIndex;
    let previousPixelRatio;
    function draw(now) {
      if (request !== current) return;
      const pixelRatio = window.devicePixelRatio || 1;
      if (pixelRatio !== previousPixelRatio) {
        // CSS size = source pixel size / device pixels per CSS pixel.
        canvas.style.width = canvas.style.height = `${FRAME_SIZE / pixelRatio}px`;
        previousPixelRatio = pixelRatio;
      }
      // Frame = floor(elapsed milliseconds × FPS / 1000) modulo the sheet's frame count.
      const index = Math.floor((now - started) * FRAMES_PER_SECOND / MILLISECONDS_PER_SECOND) % (COLUMNS * ROWS);
      if (index !== previousIndex) {
        context.clearRect(0, 0, FRAME_SIZE, FRAME_SIZE);
        context.drawImage(image, (index % COLUMNS) * FRAME_SIZE, Math.floor(index / COLUMNS) * FRAME_SIZE,
          FRAME_SIZE, FRAME_SIZE, 0, 0, FRAME_SIZE, FRAME_SIZE);
        previousIndex = index;
      }
      frame = requestAnimationFrame(now => {
        try { draw(now); }
        catch { showFallback(current); }
      });
    }
    draw(performance.now());
    return true;
  }

  return visible => {
    request?.abort();
    request = undefined;
    clearSprite();
    overlay.removeAttribute("data-fallback");
    overlay.hidden = !visible;
    if (!visible) return;
    if (trial) {
      overlay.setAttribute("data-fallback", "");
      return;
    }
    const current = request = new AbortController();
    void prepareSprite(current, performance.now()).then(ready => {
      if (!ready) showFallback(current);
    }, () => showFallback(current));
  };
}
