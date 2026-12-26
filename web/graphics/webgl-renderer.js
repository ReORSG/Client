import {viewport, renderDrawGeometryBatch, renderGeometry, PATCH_VERTEX_COUNT} from "./scene-geometry.js";
import {SceneTextSelection} from "./scene-text-selection.js";

const VERTEX=`#version 300 es
in vec2 position; in vec2 uv; out vec2 texcoord;
void main(){gl_Position=vec4(position,0.,1.);texcoord=uv;}`;
const FRAGMENT=`#version 300 es
precision highp float; uniform sampler2D image; uniform vec4 patchUV;
uniform vec4 tint; uniform bool tiled; uniform bool atlas; in vec2 texcoord; out vec4 color;
void main(){
  vec2 uv=tiled?mix(patchUV.xy,patchUV.zw,fract(texcoord)):texcoord;
  if(atlas){
    // Clamp at edge texel centers so linear filtering cannot sample a neighboring frame.
    vec2 halfTexel=0.5/vec2(textureSize(image,0));
    uv=clamp(uv,patchUV.xy+halfTexel,patchUV.zw-halfTexel);
  }
  color=texture(image,uv)*tint;
}`;

function safeInsets(canvas) {
  const style = getComputedStyle(canvas);
  return Object.fromEntries(["left", "right", "top", "bottom"].map(side =>
    [side, parseFloat(style.getPropertyValue("--safe-" + side)) || 0]));
}

export class WebGLRenderer {
  constructor(canvas, onError=()=>{}, {maxPixelRatio = Infinity, selectableText = false} = {}) {
    this.canvas=canvas; this.onError=onError; this.nodes=[]; this.textures=new Map();
    this.maxPixelRatio = maxPixelRatio;
    this.gl=canvas.getContext("webgl2",{alpha:false,premultipliedAlpha:false});
    if(!this.gl) throw Object.assign(new Error("WebGL 2 is unavailable"), {supportCode:"GRAPHICS_UNSUPPORTED"});
    this.lost=false;
    this.restoreFailed=false;
    if (selectableText) this.textSelection = new SceneTextSelection(canvas);
    this.onLost=e=>{e.preventDefault();this.lost=true;this.textSelection?.update(this);onError("WebGL context lost; input paused","GRAPHICS_INTERRUPTED");};
    this.onRestored=()=>{
      this.lost=false;
      this.textures.clear();
      try{this.initialize();this.draw(true);this.restoreFailed=false;}
      catch(error){this.lost=true;this.restoreFailed=true;onError(error,"GRAPHICS_RESTORE_FAILED");}
    };
    canvas.addEventListener("webglcontextlost",this.onLost);
    canvas.addEventListener("webglcontextrestored",this.onRestored);
    this.initialize();
    this.onViewportChange = () => {
      if (this.viewportFrame !== undefined) return;
      this.viewportFrame = requestAnimationFrame(() => {
        this.viewportFrame = undefined;
        this.draw();
      });
    };
    this.observer = new ResizeObserver(() => this.draw());
    this.observer.observe(canvas);
    // Insets can move between edges without changing the observed Canvas dimensions.
    this.viewportEvents = [[window, "resize"], [window, "reorsg-viewport-synchronized"],
      [window, "orientationchange"], [window.visualViewport, "resize"],
      [window.visualViewport, "scroll"], [window.screen?.orientation, "change"], [document, "fullscreenchange"]];
    for (const [target, event] of this.viewportEvents)
      target?.addEventListener?.(event, this.onViewportChange);
  }
  initialize() {
    const gl=this.gl, shaders=[];
    try {
      for(const [type,source] of [[gl.VERTEX_SHADER,VERTEX],[gl.FRAGMENT_SHADER,FRAGMENT]]) {
        const shader=gl.createShader(type);shaders.push(shader);gl.shaderSource(shader,source);gl.compileShader(shader);
        if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      }
      this.program=gl.createProgram();for(const shader of shaders)gl.attachShader(this.program,shader);
      gl.linkProgram(this.program);
      if(!gl.getProgramParameter(this.program,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(this.program));
    } finally { for(const shader of shaders)gl.deleteShader(shader); }
    this.buffer=gl.createBuffer(); this.vao=gl.createVertexArray();gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
    for(const [name,offset] of [["position",0],["uv",8]]) {
      const location=gl.getAttribLocation(this.program,name);gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location,2,gl.FLOAT,false,16,offset);
    }
    this.uniforms = {
      tint:gl.getUniformLocation(this.program, "tint"),
      tiled:gl.getUniformLocation(this.program, "tiled"),
      atlas:gl.getUniformLocation(this.program, "atlas"),
      patchUV:gl.getUniformLocation(this.program, "patchUV"),
    };
    gl.useProgram(this.program);gl.uniform1i(gl.getUniformLocation(this.program,"image"),0);
    gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
  }
  texture(image) {
    if(this.textures.has(image))return this.textures.get(image);
    const gl=this.gl, texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
    const error = gl.getError();
    if (error !== gl.NO_ERROR) {
      gl.deleteTexture(texture);
      throw Object.assign(new Error("Texture upload failed"), {logContext:{
        diagnostic:error === gl.OUT_OF_MEMORY ? "webgl_out_of_memory" : "webgl_texture_upload_failed",
        gl_error:error, texture_width:image.width, texture_height:image.height,
      }});
    }
    this.textures.set(image,texture);return texture;
  }
  prepareImages(images) {if(this.lost)throw new Error("WebGL context lost");for(const image of images)this.texture(image);}
  release(image) {const texture=this.textures.get(image);if(texture)this.gl.deleteTexture(texture);this.textures.delete(image);}
  setNodes(nodes) {this.nodes=nodes;this.draw(true);}
  layout() {
    const rect=this.canvas.getBoundingClientRect();
    const inset = safeInsets(this.canvas);
    const dimensionsChanged = rect.width !== this.rect?.width || rect.height !== this.rect?.height;
    const insetsChanged = Object.entries(inset).some(([side, value]) => this.insets?.[side] !== value);
    if (dimensionsChanged || insetsChanged || rect.left !== this.rect?.left || rect.top !== this.rect?.top) {
      this.pointerLayoutRevision = Symbol();
    }
    const view = dimensionsChanged || insetsChanged ? viewport(rect.width, rect.height, inset) : this.view;
    // Right and bottom margins = canvas extent − far edge of the visible game area.
    const gameRight = view ? rect.width - (view.left + view.width) : 0;
    const gameBottom = view ? rect.height - (view.top + view.height) : 0;
    if (view?.left !== this.view?.left || view?.top !== this.view?.top ||
        gameRight !== this.gameRight || gameBottom !== this.gameBottom) {
      const overlay = this.canvas.parentElement?.style;
      overlay?.setProperty("--game-left", `${view?.left ?? 0}px`);
      overlay?.setProperty("--game-top", `${view?.top ?? 0}px`);
      overlay?.setProperty("--game-right", `${gameRight}px`);
      overlay?.setProperty("--game-bottom", `${gameBottom}px`);
      this.gameRight = gameRight;
      this.gameBottom = gameBottom;
    }
    this.view=view;this.rect=rect;this.insets=inset;
    const dpr=Math.min(window.devicePixelRatio||1, this.maxPixelRatio ?? Infinity);
    const previous = this.framebuffer;
    if (rect.width !== previous?.cssWidth || rect.height !== previous?.cssHeight || dpr !== previous?.dpr) {
      this.framebuffer = {
        cssWidth:rect.width, cssHeight:rect.height, dpr,
        ...renderGeometry("size", rect.width, rect.height, dpr),
      };
    }
    const {width,height}=this.framebuffer;
    if(this.canvas.width!==width)this.canvas.width=width;if(this.canvas.height!==height)this.canvas.height=height;
  }
  clip(node) { return renderGeometry("clip", {clip:node.clip}, this.view); }
  draw(propagate=false) {
    if(this.lost)return;
    this.pointerFrameReady = false;
    try {
      this.layout();const gl=this.gl;gl.viewport(0,0,this.canvas.width,this.canvas.height);
      gl.disable(gl.SCISSOR_TEST);gl.clearColor(0,0,0,1);gl.clear(gl.COLOR_BUFFER_BIT);
      if(!this.view){this.textSelection?.update(this);return;}
      gl.useProgram(this.program);gl.bindVertexArray(this.vao);gl.activeTexture(gl.TEXTURE0);
      this.drawSprites();
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw Object.assign(new Error("WebGL draw failed"), {logContext:{
        diagnostic:error === gl.OUT_OF_MEMORY ? "webgl_out_of_memory" : "webgl_draw_error", gl_error:error,
      }});
      this.pointerFrameReady = true;
      this.textSelection?.update(this);
    } catch (error) {
      // A later successful draw must not validate a press from before the failed frame.
      this.pointerLayoutRevision = Symbol();
      if (propagate) throw error;
      this.onError(error.message, "GRAPHICS_DRAW_FAILED", {exception:error, logContext:{
        stage:"draw_webgl", framebuffer_width:this.canvas.width, framebuffer_height:this.canvas.height, ...error.logContext,
      }});
    }
  }
  drawSprites() {
    const sprites = this.nodes.flatMap(node => node.layers
      ? node.layers.map(layer => ({...node, ...layer, visible:node.visible})) : [node]);
    if (!sprites.length) return;
    const records = sprites.map(node => ({matrix:node.matrix, drawMatrix:node.drawMatrix,
      geometry:node.geometry, clip:node.clip, visible:node.visible, tint:node.tint, blend:node.blend}));
    const {plans, vertices} = renderDrawGeometryBatch(records, this.view, {width:this.rect.width,height:this.rect.height},
      {width:this.canvas.width,height:this.canvas.height});
    if (!vertices.length) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.enable(gl.SCISSOR_TEST);
    for (const [index, plan] of plans.entries()) {
      if (plan) this.drawSprite(sprites[index], plan);
    }
  }

  drawSprite(node, plan) {
    const gl=this.gl;
    gl.scissor(...plan.scissor);
    gl.blendFunc(...plan.blend);gl.uniform4fv(this.uniforms.tint,plan.tint);
    gl.bindTexture(gl.TEXTURE_2D,this.texture(node.image));
    for(const patch of plan.patches){
      gl.uniform1i(this.uniforms.tiled,patch.tiled?1:0);
      gl.uniform1i(this.uniforms.atlas,patch.atlas?1:0);
      gl.uniform4fv(this.uniforms.patchUV,patch.uv);
      gl.drawArrays(gl.TRIANGLES,patch.firstVertex,PATCH_VERTEX_COUNT);
    }
  }

  hit(node,clientX,clientY) {
    const origin = this.pointerOrigin();
    if (!origin) return false;
    return renderGeometry("hit",this.hitRecord(node),
      this.view,origin,clientX,clientY);
  }
  hitRecord(node) {
    const geometry = node.hitGeometry ?? node.geometry;
    return {matrix:node.matrix, geometry:{width:geometry?.width, height:geometry?.height},
      clip:node.clip, visible:node.visible};
  }
  hitPath(node, events) {
    const origin = this.pointerOrigin();
    return origin !== null && renderGeometry("hitPath", this.hitRecord(node), this.view, origin,
      events.map(event => [event.clientX, event.clientY]));
  }
  hitButtons(clientX,clientY) {
    const origin = this.pointerOrigin();
    if (!origin) return [];
    const buttons = this.nodes.filter(node => node.button || node.interactive);
    if (buttons.length === 0) return [];
    return renderGeometry("hits",buttons.map(node => this.hitRecord(node)),
      this.view,origin,clientX,clientY).map(index => buttons[index]);
  }
  hitViewport(clientX, clientY) {
    const origin = this.pointerOrigin();
    return origin !== null && renderGeometry("viewportHit", this.view, origin, clientX, clientY);
  }
  pointerOrigin() {
    if (this.lost || this.pointerFrameReady === false || !this.view) return null;
    const rect = this.canvas.getBoundingClientRect();
    // Rotation and resize can deliver PointerEvents before the ResizeObserver redraw.
    if (rect.width !== this.rect.width || rect.height !== this.rect.height) return null;
    return {left:rect.left, top:rect.top};
  }
  preparePointerDown() {
    if (this.pointerLayoutCurrent()) return true;
    this.draw(true);
    return this.pointerLayoutCurrent();
  }
  pointerLayoutCurrent() {
    const origin = this.pointerOrigin();
    return origin !== null && origin.left === this.rect.left && origin.top === this.rect.top &&
      (!this.insets || Object.entries(safeInsets(this.canvas))
      .every(([side, value]) => value === this.insets[side]));
  }
  destroy() {
    this.textSelection?.destroy();
    if (this.viewportFrame !== undefined) cancelAnimationFrame(this.viewportFrame);
    for (const [target, event] of this.viewportEvents)
      target?.removeEventListener?.(event, this.onViewportChange);
    this.observer.disconnect();this.canvas.removeEventListener("webglcontextlost",this.onLost);this.canvas.removeEventListener("webglcontextrestored",this.onRestored);
    for(const image of this.textures.keys())this.release(image);
    this.gl.deleteBuffer(this.buffer);this.gl.deleteVertexArray(this.vao);this.gl.deleteProgram(this.program);this.nodes=[];
  }
}
