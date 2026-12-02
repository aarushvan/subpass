# subpass

[![CI](https://github.com/aarushvan/subpass/actions/workflows/ci.yml/badge.svg)](https://github.com/aarushvan/subpass/actions/workflows/ci.yml)
[![Live Studio](https://img.shields.io/badge/Live_Studio-GitHub_Pages-1f6b3a)](https://aarushvan.github.io/subpass/)

A local shader studio, WebGL2 pass profiler, and static shader checker. Node 22 or newer is required for the CLI. The browser studio and CLI use no npm dependencies.

**[Open the live shader studio](https://aarushvan.github.io/subpass/)**

```mermaid
flowchart LR
    File["shader.glsl / shader.wgsl"] --> CLI["subpass CLI (Node 22, 0 deps)"]
    CLI -->|"check --json"| Analyzer["Static GLSL / WGSL Analyzer"]
    CLI -->|"dev (127.0.0.1 SSE)"| Studio["Browser Studio (web/index.html)"]
    Studio --> G["geometry FBO (RGBA16F)"]
    G --> B["bloom FBO (Karis + 2-pass blur)"]
    B --> T["tonemap (ACES + sRGB)"]
    T --> Timer["EXT_disjoint_timer_query_webgl2"]
```

## Quickstart

From an unpacked source directory:

```sh
node bin/subpass.mjs init shader.glsl
node bin/subpass.mjs check shader.glsl
node bin/subpass.mjs dev shader.glsl
```

Run the test suite separately from the dev server.

```sh
node --test
```

Use `npm link` from the project directory to put `subpass` on your path.

```sh
subpass dev                             # Built-in presets
subpass dev shader.glsl --port 4173      # Live file reload
subpass dev shader.wgsl --no-open        # WGSL editor and static diagnostics
subpass check shader.glsl kernel.wgsl --json
cat kernel.wgsl | subpass check - --language wgsl --json
subpass version
```

The server binds to `127.0.0.1` and opens the browser unless you pass `--no-open` or set `SUBPASS_NO_OPEN=1`. Pass `--port 0` for an ephemeral port. Save a watched file to update the browser over SSE. The watcher debounces filesystem events for 18 ms and follows atomic replacements. If filesystem event watching fails, it falls back to polling every 180 ms. You can start watching before the file exists. The server reports a missing file and reloads when it appears. A watched-file save replaces that file's browser draft. Reconnecting to the same file revision preserves browser edits. Editor changes compile after a short delay and stay in the browser. Use **Compile** or Ctrl/Command+Enter to apply edits immediately.

`check` accepts GLSL ES 3.00 and selects WGSL for files ending in `.wgsl` (case-insensitive). Use `-` once to read standard input. Use `--language glsl|wgsl` to override detection for all inputs in the command. Standard input defaults to GLSL. The command returns exit code 1 for reported errors. JSON output is an array of per-file reports. Locations are one-based. The checks cover structural syntax, delimiters, and entry points. GLSL macros and implementation-dependent preprocessor branches can require a real driver compile. The analyzer does not resolve symbols, infer types, validate shader resources, or run the driver in CI. The reported complexity score is `4 × branches + 8 × texture operations + ALU operations`. Counts are lexical estimates and do not include dynamic loop iterations, function expansion, or hardware instruction costs.

## Rendering and timing

| Stage | Work |
| --- | --- |
| `geometry` | Runs the GLSL ES 3.00 fragment shader over a fullscreen triangle, writing linear RGB to a scene framebuffer. |
| `bloom` | Downsamples the scene at half resolution with Karis luminance weighting and thresholds the highlights. Two separable blur draws ping-pong through two framebuffers. |
| `tonemap` | Combines the scene and bloom, applies exposure and the ACES filmic fit, then converts linear RGB to sRGB for display. |

The scene and bloom use RGBA16F when renderable, with RGBA8 as the compatibility format. Each checked stage has its own asynchronous `EXT_disjoint_timer_query_webgl2` elapsed query. Disjoint samples are discarded. Until reliable GPU results arrive, **CPU submission** reports the elapsed JavaScript time for issuing each pass. **Frame interval** measures the time between animation callbacks, including refresh scheduling. It is distinct from the sum of pass durations.

Turning off geometry clears the scene. Turning off bloom skips the three bloom draws. Turning off tonemap presents exposure-adjusted, clamped color without the ACES fit. **Step** pauses and advances the shader clock by 1/60 second. Failed GLSL edits leave the last successfully linked shader in the preview. The Canvas2D fallback displays an animated procedural preview with GPU timings unavailable. WGSL is checked statically and the preview continues to show its current GLSL render.

| Automatic GLSL uniform | Value |
| --- | --- |
| `vec2 u_resolution` | Framebuffer size in pixels |
| `float u_time` | Elapsed shader time in seconds |
| `vec2 u_mouse` | Normalized pointer coordinates, with the origin at the bottom left |
| `int u_frame` | Render clock frame index, also available as float or uint |

Active non-array float, int, uint and bool uniforms get controls. `u_scale` and `u_speed` start at 1, and other scalar controls start at 0. The studio has no user texture upload interface.

## Static hosting

Publish the source tree as a static site and open `/web/` within its public base URL, for example `https://<owner>.github.io/<repo>/web/`. Keep `web/` and `src/` as sibling directories in the published tree. The studio uses relative ES module paths and works as a static page under a repository subpath, with presets, editor, controls, and profiling. The static mode has no SSE connection. Use an HTTP static host for module loading.

## Static analysis benchmark

On an Apple M5 with Node v26.9.0 (`darwin/arm64`), analysis of all seven
bundled fragment shaders took **0.346146 ms median** and **0.415 ms p95**
per batch over 1,000 batches after 100 warm-up batches. The benchmark
times the static checker in-process. GPU pass timing is available in the studio.

```sh
node --input-type=module <<'JS'
import { analyzeShader } from './src/analyzer.mjs';
import { starter, presets, bloom_extract, bloom_blur, tonemap_aces } from './src/shaders.mjs';

const shaders = [starter, ...Object.values(presets), bloom_extract, bloom_blur, tonemap_aces];
function analyzeBatch() {
  for (const shader of shaders) {
    if (analyzeShader(shader).diagnostics.length) throw new Error('Unexpected diagnostic');
  }
}
for (let i = 0; i < 100; i++) analyzeBatch();
const samples = Array.from({ length: 1000 }, () => {
  const start = performance.now();
  analyzeBatch();
  return performance.now() - start;
}).sort((a, b) => a - b);
console.log(JSON.stringify({
  node: process.version, batches: samples.length, shadersPerBatch: shaders.length,
  medianMs: Number(((samples[499] + samples[500]) / 2).toFixed(6)),
  p95Ms: Number(samples[949].toFixed(6)),
}));
JS
```

## Tests and licensing

`node --test` runs analyzer, CLI, compiler-log, and live loopback HTTP/SSE tests. The live test covers reconnects, first saves, in-place and atomic saves, and removing and restoring a watched file. CI requires loopback support.

Licensed under either the [MIT License](LICENSE-MIT) or the [Apache License, Version 2.0](LICENSE-APACHE), at your option.
