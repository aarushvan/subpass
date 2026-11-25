import { bloom_blur, bloom_extract, fullscreen_vertex, pbr_sphere, tonemap_aces } from './shaders.mjs';

export const passNames = Object.freeze(['geometry', 'bloom', 'tonemap']);
const automatic = new Set(['u_resolution', 'u_time', 'u_mouse', 'u_frame']);
const fragmentPrecision = /^\uFEFF/;

export function parseCompileLog(log) {
  const diagnostics = [];
  for (const text of log.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const webgl = /^(ERROR|WARNING):\s*\d+:(\d+)(?::(\d+))?:\s*(.*)$/i.exec(text);
    const mesa = /^\d+:(\d+)(?:\((\d+)\))?:\s*(error|warning):\s*(.*)$/i.exec(text);
    const nvidia = /^\d+\((\d+)\)\s*:\s*(error|warning)\s*(.*)$/i.exec(text);
    if (webgl) {
      const [, severity, line, column, message] = webgl;
      diagnostics.push({ severity: severity.toLowerCase(), line: +line || null, column: +column || null, message });
    } else if (mesa) {
      const [, line, column, severity, message] = mesa;
      diagnostics.push({ severity: severity.toLowerCase(), line: +line || null, column: +column || null, message });
    } else if (nvidia) {
      const [, line, severity, message] = nvidia;
      diagnostics.push({ severity: severity.toLowerCase(), line: +line || null, column: null, message });
    } else {
      diagnostics.push({ severity: 'error', line: null, column: null, message: text });
    }
  }
  return diagnostics;
}

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Could not allocate a shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  const ok = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
  const log = gl.getShaderInfoLog(shader)?.trim();
  if (ok) return { shader, diagnostics: log ? parseCompileLog(log) : [] };
  gl.deleteShader(shader);
  const error = new Error(log || 'Shader compilation failed');
  error.diagnostics = parseCompileLog(error.message);
  throw error;
}

function link(gl, vertex, source) {
  const { shader, diagnostics } = compile(gl, gl.FRAGMENT_SHADER, source);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(shader);
    throw new Error('Could not allocate a shader program');
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, shader);
  gl.linkProgram(program);
  gl.detachShader(program, vertex);
  gl.detachShader(program, shader);
  gl.deleteShader(shader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program) || 'Shader linking failed';
    gl.deleteProgram(program);
    const error = new Error(message);
    error.diagnostics = parseCompileLog(message);
    throw error;
  }
  const uniforms = new Map();
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let index = 0; index < count; index++) {
    const info = gl.getActiveUniform(program, index);
    if (!info) continue;
    const location = gl.getUniformLocation(program, info.name);
    if (location !== null) uniforms.set(info.name, { ...info, type: info.type, size: info.size, location });
  }
  return { program, uniforms, diagnostics };
}

function target(gl, width, height, format, type) {
  const texture = gl.createTexture();
  const fbo = gl.createFramebuffer();
  try {
    if (!texture || !fbo) throw new Error('Could not allocate a render target');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, gl.RGBA, type, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('The render target is framebuffer-incomplete');
    }
    return { fbo, texture, width, height };
  } catch (error) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(texture);
    throw error;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
}

class PassTimer {
  constructor(gl) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.pending = [];
    this.gpu = null;
    this.cpu = {};
    this.frame = null;
  }

  clear() {
    for (const frame of this.pending) {
      for (const { query } of frame) this.gl.deleteQuery(query);
    }
    this.pending = [];
    this.gpu = null;
  }

  poll() {
    if (!this.ext) return;
    const { gl, ext } = this;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      this.clear();
      return;
    }
    while (this.pending.length) {
      const frame = this.pending[0];
      if (!frame.every(({ query }) => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))) return;
      const passTimes = {};
      for (const { name, query } of frame) {
        passTimes[name] = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(query);
      }
      this.pending.shift();
      this.gpu = passTimes;
    }
  }

  begin() {
    this.cpu = {};
    this.frame = this.ext && this.pending.length < 8 &&
      !this.gl.getParameter(this.ext.GPU_DISJOINT_EXT) ? [] : null;
  }

  measure(name, draw) {
    const { gl, ext, frame } = this;
    const query = frame ? gl.createQuery() : null;
    if (query) gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    const start = performance.now();
    try {
      draw();
    } finally {
      this.cpu[name] = performance.now() - start;
      if (query) {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        frame.push({ name, query });
      }
    }
  }

  end() {
    if (this.frame?.length) this.pending.push(this.frame);
    this.frame = null;
  }

  snapshot() {
    const enabled = Object.keys(this.cpu);
    const ready = enabled.length && enabled.every(name => this.gpu?.[name] !== undefined);
    return { times: ready ? this.gpu : this.cpu, timing: ready ? 'gpu' : 'cpu' };
  }
}

export class SubpassEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.surface = canvas;
    this.time = 0;
    this.frame = 0;
    this.frameMs = null;
    this.lastTick = null;
    this.mouse = [0.5, 0.5];
    this.passes = { geometry: true, bloom: true, tonemap: true };
    this.post = { threshold: 0.5, strength: 0.75, exposure: 1 };
    this.values = new Map();
    this.source = pbr_sphere;
    this.controls = [];
    this.paused = false;
    this.dirty = true;
    this.raf = null;
    this.onSample = () => {};
    this.onStatus = () => {};
    this.run = this.run.bind(this);
    this.contextLost = event => {
      event.preventDefault();
      this.glReady = false;
      this.contextIsLost = true;
      this.useFallback('WebGL2 context lost');
    };
    this.contextRestored = () => {
      this.contextIsLost = false;
      this.initializeGL();
      this.invalidate();
    };

    try {
      this.gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance',
      });
    } catch {
      this.gl = null;
    }
    if (this.gl) {
      canvas.addEventListener('webglcontextlost', this.contextLost);
      canvas.addEventListener('webglcontextrestored', this.contextRestored);
      this.initializeGL();
    } else {
      this.useFallback('WebGL2 unavailable');
    }
    this.invalidate();
  }

  initializeGL() {
    const { gl } = this;
    this.scene = null;
    this.targets = null;
    this.postPrograms = [];
    try {
      this.timer = new PassTimer(gl);
      this.vao = gl.createVertexArray();
      if (!this.vao) throw new Error('Could not allocate a vertex array');
      gl.bindVertexArray(this.vao);
      this.vertex = compile(gl, gl.VERTEX_SHADER, fullscreen_vertex).shader;
      for (const source of [bloom_extract, bloom_blur, tonemap_aces]) {
        this.postPrograms.push(link(gl, this.vertex, source));
      }
      this.floatRender = Boolean(gl.getExtension('EXT_color_buffer_float'));
      this.limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS));
      this.scene = link(gl, this.vertex, this.source);
      this.updateControls();
      this.fallback?.remove();
      this.fallback = null;
      this.ctx = null;
      this.surface = this.canvas;
      this.canvas.hidden = false;
      this.glReady = true;
      this.mode = 'webgl2';
      this.reason = '';
      this.onStatus(this.mode, this.reason);
    } catch (error) {
      this.releaseGL();
      this.useFallback(error.message);
    }
  }

  releaseTargets() {
    if (!this.targets) return;
    for (const { fbo, texture } of Object.values(this.targets)) {
      this.gl.deleteFramebuffer(fbo);
      this.gl.deleteTexture(texture);
    }
    this.targets = null;
  }

  releaseGL() {
    const gl = this.gl;
    this.timer?.clear();
    this.releaseTargets();
    for (const info of [this.scene, ...(this.postPrograms ?? [])]) {
      if (info) gl.deleteProgram(info.program);
    }
    gl.deleteVertexArray(this.vao ?? null);
    gl.deleteShader(this.vertex ?? null);
    this.scene = null;
    this.postPrograms = [];
    this.vao = null;
    this.vertex = null;
    this.glReady = false;
  }

  useFallback(reason) {
    this.reason = reason;
    this.controls = [];
    if (this.gl && !this.fallback) {
      this.fallback = this.canvas.cloneNode(false);
      this.fallback.removeAttribute('id');
      this.canvas.after(this.fallback);
      this.canvas.hidden = true;
    }
    this.surface = this.fallback ?? this.canvas;
    this.ctx = this.surface.getContext('2d');
    this.mode = this.ctx ? 'canvas2d' : 'unavailable';
    this.onStatus(this.mode, this.reason);
    this.invalidate();
  }

  updateControls() {
    const gl = this.gl;
    const types = new Map([[gl.FLOAT, 'float'], [gl.INT, 'int'], [gl.UNSIGNED_INT, 'uint'], [gl.BOOL, 'bool']]);
    this.controls = [];
    for (const [name, info] of this.scene.uniforms) {
      const kind = types.get(info.type);
      if (!kind || info.size !== 1 || name.includes('[') || automatic.has(name)) continue;
      const initial = name === 'u_scale' || name === 'u_speed' ? 1 : 0;
      const prior = this.values.get(name);
      const value = prior?.kind === kind ? prior.value : initial;
      this.values.set(name, { kind, value });
      this.controls.push({ name, kind, value });
    }
  }

  setShader(source) {
    const normalized = source.replace(fragmentPrecision, '').replace(/\r\n?/g, '\n');
    if (!this.glReady) return { ok: false, unavailable: true, diagnostics: [] };
    try {
      const next = link(this.gl, this.vertex, normalized);
      this.gl.deleteProgram(this.scene.program);
      this.scene = next;
      this.source = normalized;
      this.updateControls();
      this.timer.clear();
      this.invalidate();
      return { ok: true, diagnostics: next.diagnostics };
    } catch (error) {
      return { ok: false, diagnostics: error.diagnostics ?? parseCompileLog(error.message) };
    }
  }

  setUniform(name, value) {
    const control = this.controls.find(item => item.name === name);
    if (!control || !Number.isFinite(value)) return;
    const { kind } = control;
    if (kind === 'bool') value = Number(Boolean(value));
    if (kind === 'int') value = Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)));
    if (kind === 'uint') value = Math.max(0, Math.min(4294967295, Math.trunc(value)));
    control.value = value;
    this.values.set(name, { kind, value });
    this.invalidate();
  }

  setPointer(x, y) {
    this.mouse = [x, y];
    this.invalidate();
  }

  setPass(name, enabled) {
    if (!Object.hasOwn(this.passes, name)) return;
    this.passes[name] = Boolean(enabled);
    if (this.glReady) this.timer.clear();
    this.invalidate();
  }

  setPost(name, value) {
    if (!Object.hasOwn(this.post, name) || !Number.isFinite(value)) return;
    this.post[name] = Math.max(0, value);
    this.invalidate();
  }

  pause() {
    this.paused = true;
    this.lastTick = null;
    this.frameMs = null;
    this.invalidate();
  }

  resume() {
    this.paused = false;
    this.lastTick = null;
    this.invalidate();
  }

  step() {
    this.pause();
    this.time += 1 / 60;
    this.frame++;
    this.invalidate();
  }

  invalidate() {
    this.dirty = true;
    if (this.raf === null && !this.disposed) this.raf = requestAnimationFrame(this.run);
  }

  activeSize() {
    const canvas = this.surface;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(2, globalThis.devicePixelRatio || 1);
    const w = Math.max(1, rect.width * ratio);
    const h = Math.max(1, rect.height * ratio);
    const limit = this.glReady ? this.limit : 4096;
    const scale = Math.min(1, limit / w, limit / h, Math.sqrt(2400000 / (w * h)));
    const width = Math.max(1, Math.floor(w * scale));
    const height = Math.max(1, Math.floor(h * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return [width, height];
  }

  ensureTargets(width, height) {
    if (this.targets?.scene.width === width && this.targets.scene.height === height) return;
    this.releaseTargets();
    const gl = this.gl;
    const allocate = (format, type) => {
      const halfW = Math.max(1, Math.ceil(width / 2));
      const halfH = Math.max(1, Math.ceil(height / 2));
      this.targets = {};
      this.targets.scene = target(gl, width, height, format, type);
      this.targets.bloom = target(gl, halfW, halfH, format, type);
      this.targets.scratch = target(gl, halfW, halfH, format, type);
    };
    if (this.floatRender) {
      try {
        allocate(gl.RGBA16F, gl.HALF_FLOAT);
        this.format = 'RGBA16F';
        return;
      } catch {
        this.releaseTargets();
        this.floatRender = false;
      }
    }
    allocate(gl.RGBA8, gl.UNSIGNED_BYTE);
    this.format = 'RGBA8';
  }

  viewport(dest, width, height) {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, dest?.fbo ?? null);
    this.gl.viewport(0, 0, dest?.width ?? width, dest?.height ?? height);
  }

  scalar(program, name, value) {
    const info = program.uniforms.get(name);
    if (!info) return;
    const { gl } = this;
    if (info.type === gl.UNSIGNED_INT) gl.uniform1ui(info.location, value);
    else if (info.type === gl.FLOAT) gl.uniform1f(info.location, value);
    else if ([gl.INT, gl.BOOL, gl.SAMPLER_2D].includes(info.type)) gl.uniform1i(info.location, value);
  }

  vec2(program, name, x, y) {
    const info = program.uniforms.get(name);
    if (info?.type === this.gl.FLOAT_VEC2) this.gl.uniform2f(info.location, x, y);
  }

  texture(program, name, texture, unit) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    this.scalar(program, name, unit);
  }

  drawFrame(width, height) {
    const { gl, timer } = this;
    gl.activeTexture(gl.TEXTURE0);
    this.ensureTargets(width, height);
    const { scene, bloom, scratch } = this.targets;
    const [extract, blur, display] = this.postPrograms;
    const geometry = this.scene;
    const draw = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(this.vao);
    timer.begin();
    try {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (this.passes.geometry) {
        timer.measure('geometry', () => {
          this.viewport(scene);
          gl.clearColor(0, 0, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.useProgram(geometry.program);
          this.vec2(geometry, 'u_resolution', width, height);
          this.vec2(geometry, 'u_mouse', ...this.mouse);
          this.scalar(geometry, 'u_time', this.time);
          this.scalar(geometry, 'u_frame', this.frame);
          for (const { name, value } of this.controls) this.scalar(geometry, name, value);
          draw();
        });
      } else {
        this.viewport(scene);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }

      if (this.passes.bloom) {
        timer.measure('bloom', () => {
          this.viewport(bloom);
          gl.useProgram(extract.program);
          this.texture(extract, 'u_scene', scene.texture, 0);
          this.vec2(extract, 'u_outputSize', bloom.width, bloom.height);
          this.scalar(extract, 'u_threshold', this.post.threshold);
          draw();

          gl.useProgram(blur.program);
          this.viewport(scratch);
          this.texture(blur, 'u_image', bloom.texture, 0);
          this.vec2(blur, 'u_direction', 1, 0);
          draw();

          this.viewport(bloom);
          this.texture(blur, 'u_image', scratch.texture, 0);
          this.vec2(blur, 'u_direction', 0, 1);
          draw();
        });
      }

      const present = () => {
        this.viewport(null, width, height);
        gl.useProgram(display.program);
        this.texture(display, 'u_scene', scene.texture, 0);
        this.texture(display, 'u_bloom', bloom.texture, 1);
        this.vec2(display, 'u_outputSize', width, height);
        this.scalar(display, 'u_strength', this.passes.bloom ? this.post.strength : 0);
        this.scalar(display, 'u_exposure', this.post.exposure);
        this.scalar(display, 'u_useACES', this.passes.tonemap ? 1 : 0);
        draw();
      };
      if (this.passes.tonemap) timer.measure('tonemap', present);
      else present();
    } finally {
      timer.end();
    }
  }

  drawFallback(width, height) {
    const { ctx } = this;
    if (!ctx) return;
    ctx.fillStyle = '#0d120f';
    ctx.fillRect(0, 0, width, height);
    const centerX = width / 2;
    const centerY = height / 2;
    const radius = Math.min(width, height) * 0.39;
    ctx.lineWidth = Math.max(1, radius / 190);
    for (let i = 0; i < 27; i++) {
      const phase = i / 27;
      const curve = 0.68 + 0.25 * Math.sin(phase * 12 + this.time);
      ctx.beginPath();
      ctx.ellipse(centerX, centerY, radius * (0.16 + phase * 0.84), radius * curve,
        phase * 2.35 + this.time * 0.08, 0, Math.PI * 2);
      ctx.strokeStyle = i % 5 === 0 ? 'rgba(223,163,83,.30)' : 'rgba(70,198,126,.25)';
      ctx.stroke();
    }
  }

  run(timestamp) {
    this.raf = null;
    if (this.disposed) return;
    if (!this.paused) {
      if (this.lastTick !== null) {
        this.frameMs = timestamp - this.lastTick;
        this.time += Math.min(0.1, this.frameMs / 1000);
      }
      this.lastTick = timestamp;
      this.frame++;
    }
    const needsDraw = !this.paused || this.dirty;
    this.dirty = false;
    if (this.glReady) {
      this.timer.poll();
      if (needsDraw) {
        try {
          this.drawFrame(...this.activeSize());
        } catch (error) {
          if (!this.gl.isContextLost()) this.releaseGL();
          this.useFallback(error.message);
        }
      }
    }
    if (this.glReady) {
      this.onSample({ ...this.timer.snapshot(), frameMs: this.frameMs, frame: this.frame, format: this.format });
    } else {
      if (needsDraw) this.drawFallback(...this.activeSize());
      this.onSample({ times: {}, timing: 'unavailable', frameMs: this.frameMs, frame: this.frame, format: null });
    }
    if ((!this.paused || this.dirty || (this.glReady && this.timer.pending.length)) && this.raf === null) {
      this.raf = requestAnimationFrame(this.run);
    }
  }

  dispose() {
    this.disposed = true;
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.canvas.removeEventListener('webglcontextlost', this.contextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.contextRestored);
    if (this.glReady && !this.contextIsLost) this.releaseGL();
    this.fallback?.remove();
    this.canvas.hidden = false;
  }
}
