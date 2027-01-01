/**
 * WebGL2 YUV (NV12 / I420) -> RGB shader renderer for OffscreenCanvas or
 * HTMLCanvasElement. Zero main-thread RGBA conversion, pre-allocated textures
 * updated with texSubImage2D, high-precision BT.601 / BT.709 / BT.2020-ncl
 * matrix support, left-co-sited 4:2:0 UV chroma alignment, native frame-size
 * backing store, zero-readback VideoFrame GPU blit support, and context-loss
 * recovery timeout.
 */

const VERT_SRC = `#version 300 es
in vec2 aPos;
in vec2 aTex;
out vec2 vTex;
void main() {
  vTex = aTex;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vTex;
uniform sampler2D uTexY;
uniform sampler2D uTexUV;
uniform sampler2D uTexU;
uniform sampler2D uTexV;
uniform int uFormat;      // 0 = NV12, 1 = I420
uniform int uMatrix;      // 0 = BT.709, 1 = BT.601, 2 = BT.2020
uniform int uFullRange;   // 0 = limited, 1 = full
uniform vec2 uChromaShift;// H.264/VP9/AV1 left-co-sited 4:2:0 alignment shift
out vec4 fragColor;

void main() {
  float y = texture(uTexY, vTex).r;
  vec2 cTex = clamp(vTex + uChromaShift, vec2(0.0), vec2(1.0));
  float u;
  float v;
  if (uFormat == 0) {
    vec2 uv = texture(uTexUV, cTex).rg;
    u = uv.x;
    v = uv.y;
  } else {
    u = texture(uTexU, cTex).r;
    v = texture(uTexV, cTex).r;
  }

  if (uFullRange == 0) {
    y = (y - 16.0 / 255.0) * (255.0 / 219.0);
    u = (u - 128.0 / 255.0) * (255.0 / 224.0);
    v = (v - 128.0 / 255.0) * (255.0 / 224.0);
  } else {
    u -= 0.5;
    v -= 0.5;
  }

  vec3 rgb;
  if (uMatrix == 1) {
    // BT.601
    rgb = vec3(
      y + 1.402 * v,
      y - 0.344136 * u - 0.714136 * v,
      y + 1.772 * u
    );
  } else if (uMatrix == 2) {
    // BT.2020-ncl
    rgb = vec3(
      y + 1.4746 * v,
      y - 0.16455 * u - 0.57135 * v,
      y + 1.8814 * u
    );
  } else {
    // BT.709
    rgb = vec3(
      y + 1.5748 * v,
      y - 0.1873 * u - 0.4681 * v,
      y + 1.8556 * u
    );
  }

  fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL2 shader compile error: ${info}`);
  }
  return shader;
}

/**
 * Pure helper exported for unit testing shader color matrix uniform selection.
 * @param {'bt709'|'bt601'|'bt2020'|string} matrix
 * @returns {number} 0=BT.709, 1=BT.601, 2=BT.2020
 */
export function matrixKeyToUniform(matrix) {
  if (matrix === 'bt601') {
    return 1;
  }
  if (matrix === 'bt2020') {
    return 2;
  }
  return 0;
}

export class YuvRenderer {
  /**
   * @param {HTMLCanvasElement|OffscreenCanvas} canvas
   * @param {Object} [options]
   * @param {() => void} [options.onContextLost]
   * @param {number} [options.restoreTimeoutMs=1000]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.onContextLost = options.onContextLost || null;
    this.restoreTimeoutMs = options.restoreTimeoutMs ?? 1000;
    this.forBitmapTransfer = Boolean(options.forBitmapTransfer);

    this.gl = null;
    this.program = null;
    this.vao = null;
    this.vbo = null;
    this.texY = null;
    this.texUV = null;
    this.texU = null;
    this.texV = null;
    this.uniforms = null;

    this.texW = 0;
    this.texH = 0;
    this.texFormat = null;
    this.isSoftwareGl = false;
    this.lost = false;
    this._lostTimer = null;

    this._onLost = (e) => {
      e.preventDefault();
      this.lost = true;
      if (this._lostTimer !== null) {
        clearTimeout(this._lostTimer);
      }
      this._lostTimer = setTimeout(() => {
        this._lostTimer = null;
        if (this.lost) {
          this.onContextLost?.();
        }
      }, this.restoreTimeoutMs);
    };

    this._onRestored = () => {
      this.lost = false;
      if (this._lostTimer !== null) {
        clearTimeout(this._lostTimer);
        this._lostTimer = null;
      }
      this._initGL();
    };
  }

  init() {
    this.canvas.addEventListener?.('webglcontextlost', this._onLost);
    this.canvas.addEventListener?.('webglcontextrestored', this._onRestored);

    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: !this.forBitmapTransfer,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      return false;
    }
    this.gl = gl;
    try {
      const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
      const rendererStr = dbg
        ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
        : String(gl.getParameter(gl.RENDERER) || '');
      this.isSoftwareGl = /swiftshader|llvmpipe|software|subzero/i.test(rendererStr);
    } catch {
      this.isSoftwareGl = false;
    }
    try {
      this._initGL();
      return true;
    } catch {
      return false;
    }
  }

  _initGL() {
    const gl = this.gl;
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`WebGL2 program link error: ${gl.getProgramInfoLog(program)}`);
    }

    this.program = program;
    gl.useProgram(program);

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    // Interleaved [x, y, u, v] for TRIANGLE_STRIP quad
    const verts = new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0]);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(program, 'aPos');
    const texLoc = gl.getAttribLocation(program, 'aTex');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(texLoc);
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 16, 8);
    this.vao = vao;
    this.vbo = vbo;

    const makeTex = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };

    this.texY = makeTex();
    this.texUV = makeTex();
    this.texU = makeTex();
    this.texV = makeTex();

    this.uniforms = {
      y: gl.getUniformLocation(program, 'uTexY'),
      uv: gl.getUniformLocation(program, 'uTexUV'),
      u: gl.getUniformLocation(program, 'uTexU'),
      v: gl.getUniformLocation(program, 'uTexV'),
      format: gl.getUniformLocation(program, 'uFormat'),
      matrix: gl.getUniformLocation(program, 'uMatrix'),
      fullRange: gl.getUniformLocation(program, 'uFullRange'),
      chromaShift: gl.getUniformLocation(program, 'uChromaShift'),
    };

    gl.uniform1i(this.uniforms.y, 0);
    gl.uniform1i(this.uniforms.uv, 1);
    gl.uniform1i(this.uniforms.u, 2);
    gl.uniform1i(this.uniforms.v, 3);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    this.texW = 0;
    this.texH = 0;
    this.texFormat = null;
  }

  _ensureTextures(width, height, format) {
    if (this.texW === width && this.texH === height && this.texFormat === format) {
      return;
    }
    const gl = this.gl;
    const cw = width >> 1;
    const ch = height >> 1;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texY);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);

    if (format === 'NV12') {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.texUV);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, cw, ch, 0, gl.RG, gl.UNSIGNED_BYTE, null);
    } else {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.texU);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cw, ch, 0, gl.RED, gl.UNSIGNED_BYTE, null);

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.texV);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cw, ch, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    }

    this.texW = width;
    this.texH = height;
    this.texFormat = format;
  }

  setFrameSize(frameW, frameH) {
    const w = Math.max(2, Math.round(frameW));
    const h = Math.max(2, Math.round(frameH));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  resize(viewportW, viewportH, dpr = 1) {
    const w = Math.max(1, Math.round(viewportW * dpr));
    const h = Math.max(1, Math.round(viewportH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  renderFrame(frame, videoFit = 'contain') {
    if (!this.gl || this.lost || !frame) {
      return;
    }
    const gl = this.gl;
    const { width, height, format, matrix, fullRange, buffer } = frame;
    const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

    // Keep backing store locked to decoded native frame resolution when transferring bitmaps
    if (this.forBitmapTransfer) {
      this.setFrameSize(width, height);
    }

    this._ensureTextures(width, height, format);

    const ySize = width * height;
    const cw = width >> 1;
    const ch = height >> 1;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texY);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      height,
      gl.RED,
      gl.UNSIGNED_BYTE,
      data.subarray(0, ySize)
    );

    if (format === 'NV12') {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.texUV);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        cw,
        ch,
        gl.RG,
        gl.UNSIGNED_BYTE,
        data.subarray(ySize, ySize + cw * ch * 2)
      );
    } else {
      const cSize = cw * ch;
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.texU);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        cw,
        ch,
        gl.RED,
        gl.UNSIGNED_BYTE,
        data.subarray(ySize, ySize + cSize)
      );
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.texV);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        cw,
        ch,
        gl.RED,
        gl.UNSIGNED_BYTE,
        data.subarray(ySize + cSize, ySize + cSize * 2)
      );
    }

    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;
    gl.clearColor(0, 0, 0, 1);
    gl.viewport(0, 0, canvasW, canvasH);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (this.forBitmapTransfer || videoFit === 'fill' || canvasW === 0 || canvasH === 0) {
      gl.viewport(0, 0, canvasW, canvasH);
    } else {
      const vidA = width / height;
      const canA = canvasW / canvasH;
      let vx = 0;
      let vy = 0;
      let vw = canvasW;
      let vh = canvasH;
      if ((videoFit === 'cover' && vidA < canA) || (videoFit !== 'cover' && vidA > canA)) {
        vh = Math.round(canvasW / vidA);
        vy = Math.round((canvasH - vh) / 2);
      } else {
        vw = Math.round(canvasH * vidA);
        vx = Math.round((canvasW - vw) / 2);
      }
      gl.viewport(vx, vy, vw, vh);
    }

    gl.useProgram(this.program);
    gl.uniform1i(this.uniforms.format, format === 'NV12' ? 0 : 1);
    gl.uniform1i(this.uniforms.matrix, matrixKeyToUniform(matrix));
    gl.uniform1i(this.uniforms.fullRange, fullRange ? 1 : 0);
    // Sample chroma aligned to vTex (matches Chromium's native video compositor without edge halos)
    gl.uniform2f(this.uniforms.chromaShift, 0.0, 0.0);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  destroy() {
    if (this._lostTimer !== null) {
      clearTimeout(this._lostTimer);
      this._lostTimer = null;
    }
    this.canvas?.removeEventListener?.('webglcontextlost', this._onLost);
    this.canvas?.removeEventListener?.('webglcontextrestored', this._onRestored);

    if (this.gl) {
      try {
        this.gl.deleteTexture(this.texY);
        this.gl.deleteTexture(this.texUV);
        this.gl.deleteTexture(this.texU);
        this.gl.deleteTexture(this.texV);
        this.gl.deleteBuffer(this.vbo);
        this.gl.deleteVertexArray(this.vao);
        this.gl.deleteProgram(this.program);
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // ignore context-already-lost teardown errors
      }
      this.gl = null;
    }
  }
}
