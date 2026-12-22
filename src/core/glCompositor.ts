/**
 * WebGL2 GPU page compositor and unsharp-mask shader.
 *
 * When GPU rendering is active ("auto" on WebGL2-capable hardware, or explicit
 * "gpu" in Preferences), page tiles rendered by PDFium (or pdf.js) are uploaded
 * as GPU textures and composited directly on the GPU:
 *
 *   1. Pass 1 (Tile Blit): draws cached tiles onto the page framebuffer (or an
 *      offscreen FBO texture when `sharpen` is enabled). Uses bit-exact
 *      `GL_NEAREST` on 1:1 device-pixel tiles, `GL_LINEAR` on mild resampling
 *      or mid-zoom frames, and lazily-generated trilinear mipmaps
 *      (`GL_LINEAR_MIPMAP_LINEAR`) on settled >1.35× downscales.
 *   2. Pass 2 (GPU Unsharp Mask, when `sharpen` is on): runs a fullscreen
 *      3×3 separable-equivalent Gaussian unsharp mask (`weights [43, 170, 43] /
 *      256`, `amount = 230 / 256` — exact parity with Rust `render.rs`'s
 *      `sharpened()`) over the stitched FBO texture straight to the screen.
 *
 * Why two passes on the GPU when `sharpen` is on:
 *   - Parallel multi-strip PDFium tiles (`partitionExactRect`) are stitched
 *     into one continuous FBO texture BEFORE sharpening, guaranteeing zero
 *     seams along strip boundaries without needing the extra 2px CPU border
 *     margin in PDFium.
 *   - Rust skips its CPU `sharpened()` pass entirely, saving ~3–15 ms per tile
 *     and eliminating the extra border allocation.
 *   - Toggling "Sharpen page" on/off in Preferences takes <0.2 ms on the GPU
 *     with zero tile invalidation and zero PDFium re-renders.
 *
 * Falls back cleanly to Canvas2D (`cpu`) if WebGL2 is unavailable, a texture
 * exceeds `MAX_TEXTURE_SIZE`, or `webglcontextlost` fires.
 */

import type { RenderBackend } from "../types";

export type ResolvedBackend = "gpu" | "cpu";
export type TileSource = HTMLCanvasElement | ImageBitmap;

export interface GlDrawOp {
  img: TileSource;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  oneToOne: boolean;
}

export interface GlCapabilityInfo {
  supported: boolean;
  renderer?: string;
  maxTextureSize: number;
  reason?: string;
}

// ------------------------------------------------------------------ shaders

const BLIT_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
uniform vec4 uRect; // x0, y0, w, h in normalized [0..1] top-down canvas space
out vec2 vUv;
void main() {
  vUv = aPos;
  vec2 p = uRect.xy + aPos * uRect.zw;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}
`;

const BLIT_FS = `#version 300 es
precision mediump float;
uniform sampler2D uTex;
in vec2 vUv;
out vec4 fragColor;
void main() {
  fragColor = vec4(texture(uTex, vUv).rgb, 1.0);
}
`;

// Fullscreen triangle (3 vertices, no VBO needed).
const SHARPEN_VS = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// Exact 3x3 separable-equivalent Gaussian unsharp mask matching `render.rs`:
// 1D weights = [43, 170, 43] / 256 -> 2D weights over 65536:
//   corners = 43*43 = 1849, edges = 43*170 = 7310, center = 170*170 = 28900.
//   out = clamp(src + (230/256) * (src - blur), 0, 1).
// Uses `texelFetch` at integer `gl_FragCoord.xy` so 1:1 alignment is exact and
// zero half-texel rounding can occur.
const SHARPEN_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform ivec2 uMaxCoord;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 p0 = max(p - ivec2(1), ivec2(0));
  ivec2 p2 = min(p + ivec2(1), uMaxCoord);

  vec3 c00 = texelFetch(uTex, ivec2(p0.x, p0.y), 0).rgb;
  vec3 c10 = texelFetch(uTex, ivec2(p.x,  p0.y), 0).rgb;
  vec3 c20 = texelFetch(uTex, ivec2(p2.x, p0.y), 0).rgb;
  vec3 c01 = texelFetch(uTex, ivec2(p0.x, p.y ), 0).rgb;
  vec3 c11 = texelFetch(uTex, p,                 0).rgb;
  vec3 c21 = texelFetch(uTex, ivec2(p2.x, p.y ), 0).rgb;
  vec3 c02 = texelFetch(uTex, ivec2(p0.x, p2.y), 0).rgb;
  vec3 c12 = texelFetch(uTex, ivec2(p.x,  p2.y), 0).rgb;
  vec3 c22 = texelFetch(uTex, ivec2(p2.x, p2.y), 0).rgb;

  vec3 blur = (1849.0 / 65536.0) * (c00 + c20 + c02 + c22)
            + (7310.0 / 65536.0) * (c10 + c01 + c21 + c12)
            + (28900.0 / 65536.0) * c11;
  vec3 sharp = clamp(c11 + (230.0 / 256.0) * (c11 - blur), 0.0, 1.0);
  fragColor = vec4(sharp, 1.0);
}
`;

// ------------------------------------------------------------ shader helpers

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!fs) {
    gl.deleteShader(vs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// ----------------------------------------------------------- capability probe

let cachedCap: GlCapabilityInfo | null = null;
let runtimeGpuDisabled = false;
const fallbackListeners = new Set<() => void>();

/** Subscribe to runtime WebGL2 fallback notifications (e.g. context lost). */
export function onGpuFallback(cb: () => void): () => void {
  fallbackListeners.add(cb);
  return () => fallbackListeners.delete(cb);
}

/** Probe WebGL2 support once and cache the result (releases the probe context immediately). */
export function getWebGL2Info(): GlCapabilityInfo {
  if (cachedCap) return cachedCap;
  if (typeof document === "undefined") {
    cachedCap = { supported: false, maxTextureSize: 0, reason: "No DOM available" };
    return cachedCap;
  }
  try {
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const gl = probe.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) {
      cachedCap = { supported: false, maxTextureSize: 0, reason: "WebGL2 context unavailable" };
      return cachedCap;
    }
    const maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
    if (maxTex < 2048) {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      cachedCap = { supported: false, maxTextureSize: maxTex, reason: `Max texture size ${maxTex} < 2048` };
      return cachedCap;
    }
    const blitProg = linkProgram(gl, BLIT_VS, BLIT_FS);
    const sharpProg = linkProgram(gl, SHARPEN_VS, SHARPEN_FS);
    const ok = !!blitProg && !!sharpProg;
    if (blitProg) gl.deleteProgram(blitProg);
    if (sharpProg) gl.deleteProgram(sharpProg);
    let renderer: string | undefined;
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    if (dbg) {
      const r = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      if (typeof r === "string" && r.trim()) renderer = r.trim();
    }
    if (!renderer) {
      const r = gl.getParameter(gl.RENDERER);
      if (typeof r === "string" && r.trim()) renderer = r.trim();
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    cachedCap = ok
      ? { supported: true, renderer, maxTextureSize: maxTex }
      : { supported: false, maxTextureSize: maxTex, reason: "Shader compilation failed" };
    return cachedCap;
  } catch (err) {
    cachedCap = { supported: false, maxTextureSize: 0, reason: String(err) };
    return cachedCap;
  }
}

export function isWebGL2Available(): boolean {
  return !runtimeGpuDisabled && getWebGL2Info().supported;
}

/** Resolve the user's `RenderBackend` preference to the active runtime engine. */
export function resolveRenderBackend(pref?: RenderBackend): ResolvedBackend {
  if (pref === "cpu") return "cpu";
  return isWebGL2Available() ? "gpu" : "cpu";
}

// ------------------------------------------------------ per-canvas GL renderer

interface TexEntry {
  tex: WebGLTexture;
  w: number;
  h: number;
  hasMipmap: boolean;
  used: number;
}

/** Soft cap on GPU textures held per individual page renderer to keep VRAM tight. */
const MAX_TEXTURES_PER_RENDERER = 64;

class GlPageRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly maxTextureSize: number;

  private blitProg: WebGLProgram;
  private blitRectLoc: WebGLUniformLocation | null;
  private blitTexLoc: WebGLUniformLocation | null;
  private quadVao: WebGLVertexArrayObject;
  private quadVbo: WebGLBuffer;

  private sharpProg: WebGLProgram;
  private sharpTexLoc: WebGLUniformLocation | null;
  private sharpMaxCoordLoc: WebGLUniformLocation | null;
  private emptyVao: WebGLVertexArrayObject;

  private fbo: WebGLFramebuffer | null = null;
  private fboTex: WebGLTexture | null = null;
  private fboW = 0;
  private fboH = 0;

  private textures = new Map<TileSource, TexEntry>();
  private useClock = 0;
  private lost = false;
  private disposed = false;
  private onLostCb?: () => void;

  private handleContextLost = (e: Event) => {
    e.preventDefault();
    this.lost = true;
    this.textures.clear();
    this.fbo = null;
    this.fboTex = null;
    this.fboW = 0;
    this.fboH = 0;
    this.onLostCb?.();
  };

  constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, onLost?: () => void) {
    this.canvas = canvas;
    this.gl = gl;
    this.onLostCb = onLost;
    this.maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;

    const blitProg = linkProgram(gl, BLIT_VS, BLIT_FS);
    const sharpProg = linkProgram(gl, SHARPEN_VS, SHARPEN_FS);
    if (!blitProg || !sharpProg) {
      if (blitProg) gl.deleteProgram(blitProg);
      if (sharpProg) gl.deleteProgram(sharpProg);
      throw new Error("Failed to build WebGL2 compositor shaders");
    }
    this.blitProg = blitProg;
    this.blitRectLoc = gl.getUniformLocation(blitProg, "uRect");
    this.blitTexLoc = gl.getUniformLocation(blitProg, "uTex");

    this.sharpProg = sharpProg;
    this.sharpTexLoc = gl.getUniformLocation(sharpProg, "uTex");
    this.sharpMaxCoordLoc = gl.getUniformLocation(sharpProg, "uMaxCoord");

    const quadVao = gl.createVertexArray();
    const quadVbo = gl.createBuffer();
    const emptyVao = gl.createVertexArray();
    if (!quadVao || !quadVbo || !emptyVao) {
      throw new Error("Failed to allocate WebGL2 buffers");
    }
    this.quadVao = quadVao;
    this.quadVbo = quadVbo;
    this.emptyVao = emptyVao;

    // Unit quad triangle strip covering [0..1] x [0..1]
    gl.bindVertexArray(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    // Static WebGL state: opaque white PDF tiles, no depth/blend/cull needed.
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);

    // Bind texture unit 0 once for both programs.
    gl.useProgram(this.blitProg);
    if (this.blitTexLoc) gl.uniform1i(this.blitTexLoc, 0);
    gl.useProgram(this.sharpProg);
    if (this.sharpTexLoc) gl.uniform1i(this.sharpTexLoc, 0);
    gl.useProgram(null);

    canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
  }

  setOnLost(cb?: () => void): void {
    this.onLostCb = cb;
  }

  isLost(): boolean {
    return this.lost || this.disposed || this.gl.isContextLost();
  }

  private ensureFbo(w: number, h: number): boolean {
    const gl = this.gl;
    if (w > this.maxTextureSize || h > this.maxTextureSize) return false;
    if (this.fbo && this.fboTex && this.fboW === w && this.fboH === h) return true;
    if (!this.fbo) {
      this.fbo = gl.createFramebuffer();
      if (!this.fbo) return false;
    }
    if (!this.fboTex) {
      this.fboTex = gl.createTexture();
      if (!this.fboTex) return false;
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      this.releaseFbo();
      return false;
    }
    this.fboW = w;
    this.fboH = h;
    return true;
  }

  private releaseFbo(): void {
    const gl = this.gl;
    if (this.fboTex) {
      gl.deleteTexture(this.fboTex);
      this.fboTex = null;
    }
    if (this.fbo) {
      gl.deleteFramebuffer(this.fbo);
      this.fbo = null;
    }
    this.fboW = 0;
    this.fboH = 0;
  }

  private getTexture(img: TileSource, needMipmap: boolean): TexEntry | null {
    const w = img.width;
    const h = img.height;
    if (w <= 0 || h <= 0 || w > this.maxTextureSize || h > this.maxTextureSize) return null;
    const gl = this.gl;
    let entry = this.textures.get(img);
    if (entry && entry.w === w && entry.h === h) {
      entry.used = ++this.useClock;
      if (needMipmap && !entry.hasMipmap) {
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        gl.generateMipmap(gl.TEXTURE_2D);
        entry.hasMipmap = true;
      }
      return entry;
    }
    if (entry) {
      gl.deleteTexture(entry.tex);
      this.textures.delete(img);
    }
    this.pruneTexturesIfFull();
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    } catch {
      gl.deleteTexture(tex);
      return null;
    }
    let hasMipmap = false;
    if (needMipmap) {
      gl.generateMipmap(gl.TEXTURE_2D);
      hasMipmap = true;
    }
    entry = { tex, w, h, hasMipmap, used: ++this.useClock };
    this.textures.set(img, entry);
    return entry;
  }

  private pruneTexturesIfFull(): void {
    if (this.textures.size < MAX_TEXTURES_PER_RENDERER) return;
    const gl = this.gl;
    // Evict dead/released tiles first, then LRU entries down to 75% capacity.
    for (const [img, entry] of this.textures) {
      if (!img.width || !img.height) {
        gl.deleteTexture(entry.tex);
        this.textures.delete(img);
      }
    }
    if (this.textures.size < MAX_TEXTURES_PER_RENDERER) return;
    const target = Math.floor(MAX_TEXTURES_PER_RENDERER * 0.75);
    const ordered = [...this.textures.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [img, entry] of ordered) {
      if (this.textures.size <= target) break;
      gl.deleteTexture(entry.tex);
      this.textures.delete(img);
    }
  }

  deleteTileTexture(img: TileSource): void {
    if (this.lost || this.disposed) {
      this.textures.delete(img);
      return;
    }
    const entry = this.textures.get(img);
    if (!entry) return;
    this.textures.delete(img);
    this.gl.deleteTexture(entry.tex);
  }

  /**
   * Composite `ops` into the canvas (`w × h`), applying the GPU unsharp-mask
   * shader in a seamless second pass when `sharpen` is true.
   * Returns `false` if WebGL2 could not draw (caller should fall back to CPU).
   */
  render(w: number, h: number, ops: GlDrawOp[], clearWhite: boolean, sharpen: boolean, fast: boolean): boolean {
    if (this.isLost() || w <= 0 || h <= 0 || w > this.maxTextureSize || h > this.maxTextureSize) return false;
    const gl = this.gl;

    // Only run the FBO + unsharp-mask pass when sharpening is requested AND
    // we actually have tile pixels to sharpen (blank white pages need no blur).
    const useFbo = sharpen && ops.length > 0;
    if (!sharpen && this.fboTex) this.releaseFbo();
    if (useFbo && !this.ensureFbo(w, h)) return false;

    // Pass 1: Composite tiles (into FBO when sharpening, else straight to screen).
    gl.bindFramebuffer(gl.FRAMEBUFFER, useFbo ? this.fbo : null);
    gl.viewport(0, 0, w, h);
    if (clearWhite || ops.length === 0) {
      gl.clearColor(1, 1, 1, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    if (ops.length > 0) {
      gl.useProgram(this.blitProg);
      gl.bindVertexArray(this.quadVao);
      gl.activeTexture(gl.TEXTURE0);
      const invW = 1 / w;
      const invH = 1 / h;

      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const downscale = !op.oneToOne && !fast && (op.dw < op.img.width * 0.74 || op.dh < op.img.height * 0.74);
        const entry = this.getTexture(op.img, downscale);
        if (!entry) return false;
        gl.bindTexture(gl.TEXTURE_2D, entry.tex);
        if (op.oneToOne) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        } else if (downscale && entry.hasMipmap) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        } else {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }
        if (this.blitRectLoc) {
          gl.uniform4f(this.blitRectLoc, op.dx * invW, op.dy * invH, op.dw * invW, op.dh * invH);
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      gl.bindVertexArray(null);
    }

    // Pass 2: Seamless fullscreen GPU unsharp mask reading the stitched FBO.
    if (useFbo && this.fboTex) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.useProgram(this.sharpProg);
      gl.bindVertexArray(this.emptyVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
      if (this.sharpMaxCoordLoc) gl.uniform2i(this.sharpMaxCoordLoc, w - 1, h - 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    }

    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(null);
    return true;
  }

  /** Read a top-down Canvas2D-compatible RGBA rect from the WebGL2 framebuffer. */
  readPixelsTopDown(x: number, y: number, w: number, h: number): Uint8ClampedArray | null {
    if (this.isLost() || w <= 0 || h <= 0) return null;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    if (x < 0 || y < 0 || x + w > cw || y + h > ch) return null;
    const gl = this.gl;
    const raw = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    // WebGL origin is bottom-left; Canvas2D origin is top-left.
    gl.readPixels(x, ch - y - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    const out = new Uint8ClampedArray(w * h * 4);
    const rowBytes = w * 4;
    for (let row = 0; row < h; row++) {
      const srcOff = (h - 1 - row) * rowBytes;
      out.set(raw.subarray(srcOff, srcOff + rowBytes), row * rowBytes);
    }
    return out;
  }

  /** Release cached GPU textures & FBO while keeping the context reusable (offscreen page). */
  trim(): void {
    if (this.lost || this.disposed) {
      this.textures.clear();
      return;
    }
    const gl = this.gl;
    for (const entry of this.textures.values()) gl.deleteTexture(entry.tex);
    this.textures.clear();
    this.releaseFbo();
  }

  /** Permanently destroy all GPU resources and release the WebGL2 context (on canvas unmount). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
    if (!this.lost && !this.gl.isContextLost()) {
      const gl = this.gl;
      this.trim();
      gl.deleteBuffer(this.quadVbo);
      gl.deleteVertexArray(this.quadVao);
      gl.deleteVertexArray(this.emptyVao);
      gl.deleteProgram(this.blitProg);
      gl.deleteProgram(this.sharpProg);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } else {
      this.textures.clear();
    }
  }
}

// ------------------------------------------------------------ renderer pool

const renderers = new WeakMap<HTMLCanvasElement, GlPageRenderer>();
const liveRenderers = new Set<GlPageRenderer>();

function getOrCreateRenderer(canvas: HTMLCanvasElement, onLost?: () => void): GlPageRenderer | null {
  const existing = renderers.get(canvas);
  if (existing) {
    if (existing.isLost()) {
      renderers.delete(canvas);
      liveRenderers.delete(existing);
      return null;
    }
    if (onLost) existing.setOnLost(onLost);
    return existing;
  }
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    // Keep the drawing buffer intact so `drawPhotoOverlay`, eyedropper reads,
    // Dynamic Fill fallback, and `toBlob` snapshots always read live pixels.
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  if (!gl) return null;
  try {
    const r = new GlPageRenderer(canvas, gl, onLost);
    renderers.set(canvas, r);
    liveRenderers.add(r);
    return r;
  } catch {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return null;
  }
}

/** Draw composited tile ops onto a WebGL2 page `<canvas>`. Returns false if WebGL2 failed. */
export function renderPageGl(
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  ops: GlDrawOp[],
  clearWhite: boolean,
  sharpen: boolean,
  fast: boolean,
  onLost?: () => void,
): boolean {
  const r = getOrCreateRenderer(canvas, onLost);
  if (!r) return false;
  return r.render(w, h, ops, clearWhite, sharpen, fast);
}

/** Drop GPU texture cache + FBO for an off-screen page canvas (keeps context alive). */
export function trimGlCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  renderers.get(canvas)?.trim();
}

const pendingDispose = new Set<HTMLCanvasElement>();

/**
 * Schedule disposal of a WebGL2 renderer after the current commit.
 * Safe under React 18 `<StrictMode>` (which synchronously invokes `ref(null)`
 * followed by `ref(el)` on the same connected DOM node): if the canvas is
 * re-attached or remains `isConnected`, disposal is skipped; on a real unmount
 * or GPU↔CPU key swap (`!canvas.isConnected`), GPU resources and the WebGL2
 * context are freed immediately in the microtask.
 */
export function scheduleDisposeGlCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas || !renderers.has(canvas)) return;
  pendingDispose.add(canvas);
  queueMicrotask(() => {
    if (!pendingDispose.delete(canvas)) return;
    if (canvas.isConnected) return;
    disposeGlCanvas(canvas);
  });
}

/** Cancel a pending disposal when a `<canvas>` ref re-attaches (e.g. StrictMode). */
export function cancelDisposeGlCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (canvas) pendingDispose.delete(canvas);
}

/** Destroy the WebGL2 renderer and release its GPU context when a `<canvas>` unmounts. */
export function disposeGlCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  pendingDispose.delete(canvas);
  const r = renderers.get(canvas);
  if (!r) return;
  renderers.delete(canvas);
  liveRenderers.delete(r);
  r.dispose();
}

/** Called by `tileCache.ts` whenever a tile is evicted or invalidated so VRAM frees immediately. */
export function notifyGlTileReleased(img: TileSource): void {
  if (liveRenderers.size === 0) return;
  for (const r of liveRenderers) r.deleteTileTexture(img);
}

/** Globally disable GPU rendering after an unrecoverable driver failure and notify subscribers. */
export function disableGpuFallback(): void {
  if (runtimeGpuDisabled) return;
  runtimeGpuDisabled = true;
  fallbackListeners.forEach((cb) => cb());
}

/**
 * Read a top-down RGBA pixel rectangle from EITHER a Canvas2D or a WebGL2
 * `<canvas>`. Used by Eyedropper, Dynamic Fill fallback, and perf probes so
 * pixel sampling works identically in GPU and CPU modes.
 */
export function readCanvasPixels(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
): Uint8ClampedArray | null {
  if (w <= 0 || h <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
  const glRenderer = renderers.get(canvas);
  if (glRenderer) return glRenderer.readPixelsTopDown(x, y, w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx) {
    try {
      return ctx.getImageData(x, y, w, h).data;
    } catch {
      return null;
    }
  }
  return null;
}
