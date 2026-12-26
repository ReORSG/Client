const pixels = value => `${value}px`;

// Keep glyph rendering in WebGL so scene order, blending and clipping still apply.
export class SceneTextSelection {
  constructor(canvas) {
    this.layer = canvas.ownerDocument.createElement("div");
    this.layer.className = "scene-text-selection";
    canvas.after(this.layer);
    this.labels = new Map();
  }

  update(renderer) {
    const visible = new Set();
    const {view, nodes} = renderer;
    if (view && !renderer.lost) for (const [index, node] of nodes.entries()) {
      if (!node.selectableText || node.visible === false) continue;
      const clip = renderer.clip(node);
      if (!clip) continue;
      visible.add(index);
      const {text, fontSize, advance, align} = node.selectableText;
      let entry = this.labels.get(index);
      if (!entry) {
        const mask = this.layer.ownerDocument.createElement("div");
        const label = this.layer.ownerDocument.createElement("div");
        const content = this.layer.ownerDocument.createElement("span");
        label.append(content);
        mask.append(label);
        this.layer.append(mask);
        entry = {mask, label, content};
        this.labels.set(index, entry);
      }
      const {mask, label, content} = entry;
      if (content.textContent !== text) content.textContent = text;
      const {x, y, width, height} = clip;
      Object.assign(mask.style, {left:pixels(x), top:pixels(y), width:pixels(width), height:pixels(height), zIndex:index});
      const [a,b,c,d,tx,ty] = node.drawMatrix ?? node.matrix;
      const s = view.scale;
      // CSS inverts Scene Y. The raster's top-left lies half a raster size from its local center.
      const left = view.cx + tx * s - x - (a * node.geometry.width - c * node.geometry.height) * s / 2;
      const top = view.cy - ty * s - y + (b * node.geometry.width - d * node.geometry.height) * s / 2;
      Object.assign(label.style, {transform:`matrix(${a*s},${-b*s},${-c*s},${d*s},${left},${top})`,
        width:pixels(node.geometry.width), fontSize:pixels(fontSize), lineHeight:pixels(advance),
        textAlign:align ?? "center"});
    }
    for (const [index, entry] of this.labels) if (!visible.has(index)) {
      entry.mask.remove();
      this.labels.delete(index);
    }
  }

  destroy() { this.layer.remove(); }
}
