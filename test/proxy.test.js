import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { proxyVar, nodeUsesEnvProxy, needsProxyRestart, proxyHint } from '../src/proxy.js';
import { GitHub } from '../src/github.js';

const BIN = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('which Node versions can send fetch through the proxy variables', () => {
  for (const v of ['22.21.0', '22.24.1', '24.0.0', '25.2.0']) assert.equal(nodeUsesEnvProxy(v), true, v);
  for (const v of ['20.19.0', '22.20.0', '21.7.3', '23.11.0']) assert.equal(nodeUsesEnvProxy(v), false, v);
});

test('the CLI starts again only when a proxy is set, Node can use it and it is not on yet', () => {
  assert.equal(proxyVar({}), null);
  assert.equal(proxyVar({ HTTPS_PROXY: ' ' }), null);
  assert.equal(proxyVar({ https_proxy: 'http://p:3128' }), 'https_proxy');
  assert.equal(needsProxyRestart({ HTTPS_PROXY: 'http://p:3128' }, '24.1.0'), true);
  assert.equal(needsProxyRestart({ HTTPS_PROXY: 'http://p:3128', NODE_USE_ENV_PROXY: '1' }, '24.1.0'), false, 'never twice');
  assert.equal(needsProxyRestart({ HTTPS_PROXY: 'http://p:3128' }, '20.19.0'), false, 'an old Node gets the hint instead');
  assert.equal(needsProxyRestart({}, '24.1.0'), false);
});

test('a failed GitHub call names the proxy that fetch is not using', () => {
  assert.equal(proxyHint({}, '24.1.0'), null);
  assert.equal(proxyHint({ HTTPS_PROXY: 'x', NODE_USE_ENV_PROXY: '1' }, '24.1.0'), null);
  assert.match(proxyHint({ HTTPS_PROXY: 'x' }, '20.19.0'), /HTTPS_PROXY is set, but Node 20\.19\.0 can't send Sureship's requests through a proxy: use Node 22\.21 or newer/);
  assert.match(proxyHint({ HTTP_PROXY: 'x' }, '24.1.0'), /run with NODE_USE_ENV_PROXY=1/);
});

test('a network failure behind an unused proxy says so; one without a proxy is left as it is', async () => {
  const failing = async () => {
    throw new TypeError('fetch failed', { cause: new Error('connect ETIMEDOUT 140.82.112.6:443') });
  };
  const saved = { ...process.env };
  try {
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];
    await assert.rejects(new GitHub({ token: 't', repo: 'o/r', fetch: failing }).getPR(1), /^TypeError: fetch failed$/);
    process.env.HTTPS_PROXY = 'http://proxy.example:3128';
    await assert.rejects(
      new GitHub({ token: 't', repo: 'o/r', fetch: failing }).getPR(1),
      /GitHub GET \/repos\/o\/r\/pulls\/1 failed: connect ETIMEDOUT 140\.82\.112\.6:443\. HTTPS_PROXY is set/,
    );
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('behind a proxy the CLI sends its GitHub calls through it, without the experimental warning', { skip: !nodeUsesEnvProxy() && 'this Node cannot use the proxy variables' }, async () => {
  // a stand-in proxy: GitHub's address can't be reached directly, only through it
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  // Node's fetch tunnels through a proxy with CONNECT, even to an http address: refuse the tunnel
  proxy.on('connect', (req, socket) => {
    seen.push(req.url);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const { port } = proxy.address();
  const env = { ...process.env, HTTP_PROXY: `http://127.0.0.1:${port}`, NO_PROXY: '', no_proxy: '', GITHUB_API_URL: 'http://github.invalid', GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' };
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'http_proxy', 'NODE_USE_ENV_PROXY', 'GITHUB_SHA', 'GITHUB_REF_NAME', 'GITHUB_REF_TYPE']) delete env[k];
  const child = spawn(process.execPath, [BIN, 'verify-deploy', '0123456789abcdef0123456789abcdef01234567', '--branch', 'main'], { env });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  await new Promise((r) => child.on('close', r));
  proxy.close();
  assert.ok(seen.length > 0 && seen.every((u) => /^(http:\/\/)?github\.invalid(:80)?(\/|$)/.test(u)), `the proxy saw ${JSON.stringify(seen)}; stderr: ${stderr}`);
  assert.doesNotMatch(stderr, /UNDICI|experimental/);
});
