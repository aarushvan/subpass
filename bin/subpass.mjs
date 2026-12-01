#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unwatchFile, watch, watchFile } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzeShader, shaderLanguage } from '../src/analyzer.mjs';
import { starter } from '../src/shaders.mjs';

const version = '0.1.0';
const host = '127.0.0.1';
const usage = `subpass v${version}
  subpass dev [shader.glsl] [--port 4173] [--no-open]
  subpass check <file...|-> [--language glsl|wgsl] [--json]
  subpass init <name.glsl>
  subpass version`;
const assets = new Map([
  ['/', ['../web/index.html', 'text/html; charset=utf-8']],
  ['/src/analyzer.mjs', ['../src/analyzer.mjs', 'text/javascript; charset=utf-8']],
  ['/src/shaders.mjs', ['../src/shaders.mjs', 'text/javascript; charset=utf-8']],
  ['/src/profiler.mjs', ['../src/profiler.mjs', 'text/javascript; charset=utf-8']],
]);

function parse(args, flags) {
  const options = {};
  const files = [];
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (literal || arg === '-' || !arg.startsWith('-')) {
      files.push(arg);
      continue;
    }
    if (arg === '--') {
      literal = true;
      continue;
    }
    const split = arg.indexOf('=');
    const flag = split === -1 ? arg : arg.slice(0, split);
    if (!Object.hasOwn(flags, flag)) throw new Error(`Unknown option: ${flag}`);
    if (flags[flag]) {
      const value = split === -1 ? args[++i] : arg.slice(split + 1);
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      options[flag] = value;
    } else {
      if (split !== -1) throw new Error(`${flag} takes no value`);
      options[flag] = true;
    }
  }
  return { options, files };
}

async function check(args) {
  const { files, options } = parse(args, { '--json': false, '--language': true });
  const override = options['--language'];
  if (override && !['glsl', 'wgsl'].includes(override)) throw new Error('--language must be glsl or wgsl');
  if (files.filter(file => file === '-').length > 1) throw new Error('Read stdin at most once');
  if (!files.length) throw new Error('Usage: subpass check <file...|-> [--language glsl|wgsl] [--json]');
  const results = [];
  for (const file of files) {
    const language = override ?? shaderLanguage(file);
    let source;
    try {
      source = file === '-' ? await text(process.stdin) : await readFile(file, 'utf8');
    } catch (error) {
      results.push({
        file, language, diagnostics: [{ severity: 'error', line: 1, column: 1, message: error.message }],
      });
      continue;
    }
    results.push({ file, ...analyzeShader(source, { language }) });
  }
  if (options['--json']) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const { file, diagnostics, complexity } of results) {
      if (!diagnostics.length) console.log(`${file}: OK (complexity ${complexity.score})`);
      for (const { line, column, message } of diagnostics) {
        console.error(`${file}:${line}:${column}: error: ${message}`);
      }
    }
  }
  if (results.some(result => result.diagnostics.length)) process.exitCode = 1;
}

async function init(args) {
  const { files } = parse(args, {});
  if (files.length !== 1 || !/\.glsl$/i.test(files[0])) {
    throw new Error('Usage: subpass init <name.glsl>');
  }
  try {
    await writeFile(files[0], starter, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`${files[0]} already exists`);
    throw error;
  }
  console.log(`Created ${files[0]}`);
}

function openBrowser(url) {
  const [command, ...flags] = process.platform === 'darwin' ? ['open'] :
    process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler'] : ['xdg-open'];
  const child = spawn(command, [...flags, url], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

function event(type, payload, id) {
  return `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

async function dev(args) {
  const { files, options } = parse(args, { '--port': true, '--no-open': false });
  if (files.length > 1) throw new Error('Usage: subpass dev [shader.glsl] [--port 4173]');
  const portText = options['--port'] ?? '4173';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port > 65535) throw new Error('--port must be an integer from 0 to 65535');
  const path = files.length ? resolve(files[0]) : null;
  const name = path && basename(path);
  const language = name && shaderLanguage(name);
  const clients = new Set();
  const stream = randomUUID();
  let revision = 0;
  let lastSource;
  let lastError;
  let currentShader;
  let currentError;
  let watcher;
  let polling = false;
  let timer;
  let stopped = false;
  let reading = false;
  let dirty = false;

  function send(client, frame) {
    if (client.destroyed) return;
    if (client.writableLength > 1024 * 1024) client.destroy();
    else client.write(frame);
  }

  function publish(type, data) {
    revision++;
    const id = `${stream}:${revision}`;
    const snapshot = { revision, frame: event(type, { ...data, revision }, id) };
    if (type === 'shader') {
      currentShader = snapshot;
      currentError = undefined;
    } else {
      currentError = snapshot;
    }
    for (const client of clients) send(client, snapshot.frame);
  }

  async function refresh() {
    if (stopped) return;
    dirty = true;
    if (reading) return;
    reading = true;
    try {
      while (dirty && !stopped) {
        dirty = false;
        try {
          let source;
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              source = await readFile(path, 'utf8');
              break;
            } catch (error) {
              if (error.code !== 'ENOENT' || attempt === 3) throw error;
              await delay(25);
            }
          }
          if (!stopped && (lastSource !== source || lastError !== undefined)) {
            lastSource = source;
            lastError = undefined;
            publish('shader', { file: name, language, source });
          }
        } catch (error) {
          const message = `${name}: ${error.code ?? error.message}`;
          if (!stopped && lastError !== message) {
            lastError = message;
            publish('shader-error', { file: name, message });
          }
        }
      }
    } finally {
      reading = false;
    }
  }

  function refreshSoon() {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), 18);
  }

  function usePolling(error) {
    if (stopped || polling) return;
    console.error(`File watcher: ${error.code ?? error.message}; using stat polling`);
    watcher?.close();
    watcher = null;
    watchFile(path, { interval: 180 }, refreshSoon);
    polling = true;
    refreshSoon();
  }

  if (path) {
    // Watching the parent keeps the subscription intact across editor atomic saves.
    try {
      watcher = watch(dirname(path), (_kind, changed) => {
        if (changed == null || changed.toLowerCase() === name.toLowerCase()) refreshSoon();
      });
      watcher.on('error', usePolling);
    } catch (error) {
      usePolling(error);
    }
    await refresh();
  }

  const server = createServer(async (req, res) => {
    const authority = req.headers.host;
    if (!authority || ![host, 'localhost'].includes(authority.replace(/:\d+$/, ''))) {
      res.writeHead(403).end('Local access required');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const pathname = req.url.split('?')[0];
    if (pathname === '/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      clients.add(res);
      res.on('close', () => clients.delete(res));
      send(res, 'retry: 1000\n: connected\n\n');
      const lastId = req.headers['last-event-id'];
      const cursor = lastId?.startsWith(`${stream}:`) ? Number(lastId.slice(stream.length + 1)) : 0;
      const since = Number.isSafeInteger(cursor) && cursor <= revision ? cursor : 0;
      if (currentShader?.revision > since) send(res, currentShader.frame);
      if (currentError?.revision > since) send(res, currentError.frame);
      return;
    }
    if (pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).end();
      return;
    }
    const asset = assets.get(pathname);
    if (!asset) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    try {
      const [file, contentType] = asset;
      let content = await readFile(new URL(file, import.meta.url));
      if (pathname === '/') {
        content = content.toString().replace('data-subpass-mode="static"', 'data-subpass-mode="dev"');
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(content),
        'X-Content-Type-Options': 'nosniff',
      }).end(req.method === 'HEAD' ? undefined : content);
    } catch {
      res.writeHead(500).end('Could not read studio asset');
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) send(client, ': ping\n\n');
  }, 15000).unref();

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearInterval(heartbeat);
    watcher?.close();
    if (polling) unwatchFile(path, refreshSoon);
    for (const client of clients) client.end();
    server.close();
  }

  try {
    await new Promise((fulfill, reject) => {
      server.once('error', reject);
      server.listen(port, host, fulfill);
    });
  } catch (error) {
    stop();
    throw error;
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const url = `http://${host}:${server.address().port}/`;
  console.log(`subpass dev ${url}`);
  if (name) console.log(`Watching ${name}`);
  if (!options['--no-open'] && !process.env.SUBPASS_NO_OPEN) openBrowser(url);
}

async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') console.log(usage);
  else if (['version', '--version', '-v'].includes(command) && !args.length) console.log(`subpass v${version}`);
  else if (command === 'check') await check(args);
  else if (command === 'init') await init(args);
  else if (command === 'dev') await dev(args);
  else throw new Error(`Unknown command: ${command}\n${usage}`);
}

main(process.argv.slice(2)).catch(error => {
  console.error(`subpass: ${error.message}`);
  process.exitCode = 1;
});
