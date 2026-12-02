import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyzeShader } from '../src/analyzer.mjs';
import { parseCompileLog } from '../src/profiler.mjs';
import { bloom_blur, bloom_extract, presets, starter, tonemap_aces } from '../src/shaders.mjs';

const cli = fileURLToPath(new URL('../bin/subpass.mjs', import.meta.url));
const execute = promisify(execFile);

function run(...args) {
  return execute(process.execPath, [cli, ...args]);
}

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'subpass-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('GLSL extracts uniforms, samplers, functions and lexical complexity', () => {
  const source = [
    '#version 300 es',
    'precision highp float;',
    'uniform sampler2D picture;',
    'uniform vec2 size;',
    'uniform float levels[4], gain;',
    'out vec4 color;',
    'float amplify(float n) { return n * gain; }',
    '// if texture() { }',
    'void main() {',
    '  if (size.x > 1.0) color = texture(picture, gl_FragCoord.xy / size);',
    '  else color = vec4(amplify(levels[0]));',
    '}',
  ].join('\n');
  const result = analyzeShader(source);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.uniforms.map(item => item.name), ['picture', 'size', 'levels', 'gain']);
  assert.equal(result.uniforms[2].array, '[4]');
  assert.deepEqual(result.samplers.map(item => item.name), ['picture']);
  assert.deepEqual(result.functions.map(item => item.name), ['amplify', 'main']);
  assert.deepEqual(result.complexity, { branches: 1, textureTaps: 1, alu: 3, score: 15 });
});

test('all supplied GLSL fragment shaders pass the analyzer', () => {
  for (const source of [starter, ...Object.values(presets), bloom_extract, bloom_blur, tonemap_aces]) {
    assert.deepEqual(analyzeShader(source).diagnostics, []);
  }
});

test('GLSL reports exact lines for a missing semicolon, bad expression and missing brace', () => {
  const missing = analyzeShader('#version 300 es\r\nvoid main() {\r\n  float a = 2.0\r\n  return;\r\n}');
  assert.deepEqual(missing.diagnostics.map(({ line, message }) => [line, message]), [[3, "Expected ';'"]]);
  const malformed = analyzeShader('#version 300 es\nvoid main() {\n  float a = 2.0 * ;\n}');
  assert.deepEqual(malformed.diagnostics.map(({ line, column, message }) => [line, column, message]),
    [[3, 19, 'Expected expression']]);
  const unclosed = analyzeShader('#version 300 es\n\nvoid main() {\n  return;');
  assert.deepEqual(unclosed.diagnostics.map(({ line, message }) => [line, message]), [[3, "Unclosed '{'"]]);
});

test('GLSL validates version and entry point and skips literal disabled branches', () => {
  assert.match(analyzeShader('void main() {}').diagnostics[0].message, /version 300 es/);
  assert.match(analyzeShader('#version 300 es\nvoid main();').diagnostics[0].message, /definition/);
  assert.match(analyzeShader('#version 300 es\nfloat main() {}').diagnostics[0].message, /void main/);
  const shader = '#version 300 es\n#if 0\n{\n#else\nvoid main() {}\n#endif';
  assert.deepEqual(analyzeShader(shader).diagnostics, []);
});

test('GLSL skips impossible branches after unknown conditions and handles compact directives', () => {
  const source = `#version 300 es
#if(UNKNOWN)
uniform float potential;
#elif(0)
{
#elif(1)
void main() {}
#elif OTHER
{
#else
{
#endif`;
  const result = analyzeShader(source);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.uniforms.map(({ name }) => name), ['potential']);
  assert.equal(result.entryPoints[0].line, 7);
});

test('shader diagnostics preserve locations across BOM and newline styles', () => {
  const lines = ['#version 300 es', 'void main() {', '  float n = ;', '}'];
  const expected = analyzeShader(lines.join('\n')).diagnostics;
  assert.ok(expected.some(diagnostic => diagnostic.line === 3 && diagnostic.column === 13));
  for (const newline of ['\r\n', '\r']) {
    const result = analyzeShader('\uFEFF' + lines.join(newline));
    assert.deepEqual(result.diagnostics, expected);
  }
});

test('WGSL tracks stage metadata, nested template types and resource bindings', () => {
  const source = [
    '/* Outer /* nested */ comment */',
    'struct Params { color: vec4<f32>, gain: f32, }',
    '@group(0) @binding(0) var<uniform> params: Params;',
    '@group(0) @binding(1) var image: texture_2d<f32>;',
    '@group(0) @binding(2) var linear_sampler: sampler;',
    'override WIDTH: u32 = 8u;',
    '@compute @workgroup_size(WIDTH, 4, 2u)',
    'fn compute_main(@builtin(global_invocation_id) id: vec3<u32>) {',
    '  var cells: array<vec4<f32>, 4>;',
    '  if id.x > 0u { cells[0] = params.color; }',
    '}',
    '@fragment fn fs() -> @location(0) vec4<f32> {',
    '  return textureSample(image, linear_sampler, vec2f(0.5));',
    '}',
  ].join('\n');
  const result = analyzeShader(source, { language: 'wgsl' });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.workgroupSizes, [{ name: 'compute_main', size: ['WIDTH', 4, 2], line: 7 }]);
  assert.deepEqual(result.entryPoints.map(({ stage }) => stage), ['compute', 'fragment']);
  assert.deepEqual(result.uniforms, [{ name: 'params', type: 'Params', line: 3, storage: 'uniform', group: 0, binding: 0 }]);
  assert.deepEqual(result.samplers.map(({ name, binding }) => [name, binding]), [['image', 1], ['linear_sampler', 2]]);
  assert.equal(result.complexity.textureTaps, 1);
});

test('WGSL diagnoses malformed declarations, missing stages and invalid workgroup sizes', () => {
  const check = text => analyzeShader(text, { language: 'wgsl' }).diagnostics;
  assert.deepEqual(check('@compute @workgroup_size(1) fn c() {\n  let x = ;\n}').map(d => d.line), [2]);
  assert.match(check('fn main() {}')[0].message, /entry point/);
  assert.match(check('@compute fn main() {}')[0].message, /workgroup_size/);
  assert.match(check('@workgroup_size(1) @fragment fn main() {}')[0].message, /only for compute/);
  assert.match(check('@compute @workgroup_size(0u) fn main() {}')[0].message, /positive/);
  assert.match(check('@compute @workgroup_size(1, 1, 1, 1) fn main() {}')[0].message, /1 to 3/);
  assert.match(check('@compute @workgroup_size(1) fn main() {\n /* never closed')[1].message, /comment/);
});

test('browser compile logs preserve WebGL and driver line numbers', () => {
  const logs = [
    "ERROR: 0:9: 'oops' : syntax error",
    '0:14(3): warning: unused',
    '0(21) : error C0000: invalid',
    'link failed',
  ].join('\n');
  assert.deepEqual(parseCompileLog(logs).map(d => [d.severity, d.line, d.column]),
    [['error', 9, null], ['warning', 14, 3], ['error', 21, null], ['error', null, null]]);
});

test('CLI version, init, no-clobber and check', async t => {
  const dir = await directory(t);
  const file = join(dir, 'shader.glsl');
  assert.equal((await run('version')).stdout.trim(), 'subpass v0.1.0');
  assert.match((await run('init', file)).stdout, /Created/);
  assert.equal(await readFile(file, 'utf8'), starter);
  await assert.rejects(run('init', file), { code: 1, stderr: /already exists/ });
  assert.equal(await readFile(file, 'utf8'), starter);
  assert.match((await run('check', file)).stdout, /OK/);
  const json = JSON.parse((await run('check', file, '--json')).stdout);
  assert.deepEqual(json.map(({ diagnostics }) => diagnostics), [[]]);
  assert.equal(json[0].language, 'glsl');
});

test('CLI check reports mixed-file JSON and uses a nonzero exit on errors', async t => {
  const dir = await directory(t);
  const valid = join(dir, 'valid.WGSL');
  const invalid = join(dir, 'invalid.glsl');
  const missing = join(dir, 'missing.glsl');
  await writeFile(valid, '@compute @workgroup_size(8) fn main() {}');
  await writeFile(invalid, '#version 300 es\nvoid main() {\n float x = ;\n}');
  await assert.rejects(run('check', '--json', valid, invalid, missing), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, '');
    const reports = JSON.parse(error.stdout);
    assert.deepEqual(reports.map(report => report.file), [valid, invalid, missing]);
    assert.deepEqual(reports[0].diagnostics, []);
    assert.deepEqual(reports[0].workgroupSizes[0].size, [8, 1, 1]);
    assert.equal(reports[1].diagnostics[0].line, 3);
    assert.match(reports[2].diagnostics[0].message, /ENOENT/);
    return true;
  });
  await assert.rejects(run('check', invalid), { code: 1, stderr: /invalid\.glsl:3:\d+: error/ });
});

test('CLI reads stdin alongside files and accepts a language override', async t => {
  const dir = await directory(t);
  const file = join(dir, 'main.shader');
  const wgsl = '@compute @workgroup_size(8) fn main() {}';
  await writeFile(file, wgsl);
  for (const [language, input] of [['wgsl', wgsl], ['glsl', starter]]) {
    const args = ['check', '-', '--json'];
    if (language === 'wgsl') args.push('--language=wgsl', file);
    const check = run(...args);
    check.child.stdin.end(input);
    const reports = JSON.parse((await check).stdout);
    assert.deepEqual(reports.map(report => report.file), language === 'wgsl' ? ['-', file] : ['-']);
    for (const report of reports) {
      assert.equal(report.language, language);
      assert.deepEqual(report.diagnostics, []);
    }
  }
  const invalid = run('check', '-', '--json');
  invalid.child.stdin.end('#version 300 es\nvoid main() { float x = ; }');
  await assert.rejects(invalid, error => error.code === 1 && JSON.parse(error.stdout)[0].diagnostics[0].line === 2);
  await assert.rejects(run('check', '-', '-'), { code: 1, stderr: /stdin at most once/ });
  await assert.rejects(run('check', '-', '--language=js'), { code: 1, stderr: /must be glsl or wgsl/ });
});

async function* sse(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        const event = frame.find(line => line.startsWith('event: '))?.slice(7);
        const data = frame.find(line => line.startsWith('data: '))?.slice(6);
        const id = frame.find(line => line.startsWith('id: '))?.slice(4);
        if (event && data) yield { event, id, data: JSON.parse(data) };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

test('dev serves the studio and reloads in-place and atomic saves over loopback SSE',
  { timeout: 15000 }, async t => {
    const dir = await directory(t);
    const shader = join(dir, 'watched.glsl');
    const child = spawn(process.execPath, [cli, 'dev', shader, '--port', '0', '--no-open'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    t.after(async () => {
      controller.abort();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    });
    let out = '';
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const origin = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.stdout.setEncoding('utf8').on('data', chunk => {
        out += chunk;
        const match = out.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (match) resolve(match[0]);
      });
      closed.then(() => reject(new Error(stderr || 'Server exited before listening')), reject);
    }).catch(error => {
      if (!process.env.CI && /listen (?:EPERM|EACCES)/.test(error.message)) {
        t.skip('Loopback listen is blocked by the execution sandbox');
        return null;
      }
      throw error;
    });
    if (!origin) return;
    const studio = await fetch(origin, { signal });
    assert.equal(studio.status, 200);
    assert.match(await studio.text(), /data-subpass-mode="dev"/);
    const module = await fetch(new URL('src/profiler.mjs', origin), { signal });
    assert.match(module.headers.get('content-type'), /javascript/);
    assert.match(await module.text(), /class SubpassEngine/);
    const response = await fetch(new URL('events', origin), { signal });
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const updates = sse(response.body);
    t.after(() => updates.return());
    const missing = (await updates.next()).value;
    assert.equal(missing.event, 'shader-error');
    assert.match(missing.data.message, /ENOENT/);
    await writeFile(shader, starter);
    const initial = (await updates.next()).value;
    assert.equal(initial.event, 'shader');
    assert.equal(initial.data.source, starter);
    assert.equal(initial.data.file, 'watched.glsl');
    assert.equal(initial.data.language, 'glsl');

    const reconnected = await fetch(new URL('events', origin), {
      signal, headers: { 'Last-Event-ID': initial.id },
    });
    const resumed = sse(reconnected.body);
    t.after(() => resumed.return());

    const modified = starter.replace('9.0', '7.0');
    await writeFile(shader, modified);
    const next = (await updates.next()).value;
    assert.equal(next.event, 'shader');
    assert.equal(next.data.source, modified);
    assert.ok(next.data.revision > initial.data.revision);
    assert.deepEqual((await resumed.next()).value, next);

    const replaced = starter.replace('9.0', '3.0');
    const temp = join(dir, 'watched.glsl.tmp');
    await writeFile(temp, replaced);
    await rename(temp, shader);
    const atomic = (await updates.next()).value;
    assert.equal(atomic.event, 'shader');
    assert.equal(atomic.data.source, replaced);
    assert.ok(atomic.data.revision > next.data.revision);

    await unlink(shader);
    const removed = (await updates.next()).value;
    assert.equal(removed.event, 'shader-error');
    assert.match(removed.data.message, /ENOENT/);
    const late = await fetch(new URL('events', origin), { signal });
    const snapshot = sse(late.body);
    t.after(() => snapshot.return());
    assert.deepEqual((await snapshot.next()).value, atomic);
    assert.deepEqual((await snapshot.next()).value, removed);

    const missed = await fetch(new URL('events', origin), {
      signal, headers: { 'Last-Event-ID': atomic.id },
    });
    const missedUpdates = sse(missed.body);
    t.after(() => missedUpdates.return());
    assert.deepEqual((await missedUpdates.next()).value, removed);

    const caughtUp = await fetch(new URL('events', origin), {
      signal, headers: { 'Last-Event-ID': removed.id },
    });
    const caughtUpUpdates = sse(caughtUp.body);
    t.after(() => caughtUpUpdates.return());

    await writeFile(shader, replaced);
    const restored = (await updates.next()).value;
    assert.equal(restored.event, 'shader');
    assert.equal(restored.data.source, replaced);
    assert.ok(restored.data.revision > removed.data.revision);
    assert.deepEqual((await caughtUpUpdates.next()).value, restored);
  });
