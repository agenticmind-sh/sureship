import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { proxyVar, nodeUsesEnvProxy, needsProxyRestart, proxyHint, commandEnv, RESTART_MARK } from '../src/proxy.js';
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
  // the person already chose: NODE_USE_ENV_PROXY=0 turns it off, --use-env-proxy turns it on
  assert.equal(needsProxyRestart({ HTTPS_PROXY: 'x', NODE_USE_ENV_PROXY: '0' }, '24.1.0'), false);
  assert.equal(needsProxyRestart({ HTTPS_PROXY: 'x', NODE_OPTIONS: '--max-old-space-size=512 --use-env-proxy' }, '24.6.0'), false);
  assert.equal(proxyHint({ HTTPS_PROXY: 'x', NODE_USE_ENV_PROXY: '0' }, '24.1.0'), null);
});

test("a project's own commands get the person's environment, not the CLI's proxy setting", () => {
  const env = { PATH: '/bin', HTTPS_PROXY: 'x', NODE_USE_ENV_PROXY: '1', [RESTART_MARK]: '1' };
  assert.deepEqual(commandEnv(env), { PATH: '/bin', HTTPS_PROXY: 'x' });
  const own = { PATH: '/bin', NODE_USE_ENV_PROXY: '1' };
  assert.equal(commandEnv(own), own, 'a setting the person made stays');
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
  const code = await new Promise((r) => child.on('close', r));
  proxy.close();
  assert.equal(code, 1, `verify-deploy fails on GitHub's 404, and the exit code comes through: ${stderr}`);
  assert.ok(seen.length > 0 && seen.every((u) => /^(http:\/\/)?github\.invalid(:80)?(\/|$)/.test(u)), `the proxy saw ${JSON.stringify(seen)}; stderr: ${stderr}`);
  assert.doesNotMatch(stderr, /UNDICI|experimental/);
});

function gateRepo(gateRun) {
  const root = mkdtempSync(join(tmpdir(), 'sureship-proxy-'));
  const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'Test');
  mkdirSync(join(root, '.sureship'));
  writeFileSync(join(root, '.sureship/config.json'), JSON.stringify({ version: 1, reviewers: { keys: [] }, gates: [{ name: 'unit', run: gateRun }] }));
  writeFileSync(join(root, '.gitignore'), 'out/\n.sureship/state/\n');
  writeFileSync(join(root, 'a.js'), '1\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  writeFileSync(join(root, 'a.js'), '2\n');
  g('commit', '-qam', 'change');
  mkdirSync(join(root, 'out'));
  return root;
}
const proxied = () => {
  const env = { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', GITHUB_TOKEN: '', GH_TOKEN: '' };
  delete env.NODE_USE_ENV_PROXY;
  delete env[RESTART_MARK];
  return env;
};
const evidenceIn = (root) => (existsSync(join(root, '.sureship/state')) ? readdirSync(join(root, '.sureship/state')).filter((f) => f.endsWith('.evidence.json')) : []);

test('behind a proxy, gates run without the CLI proxy setting and without its warning', { skip: !nodeUsesEnvProxy() && 'this Node cannot use the proxy variables' }, () => {
  const root = gateRepo(`node -e "require('fs').writeFileSync('out/env.txt', String(process.env.NODE_USE_ENV_PROXY) + ' ' + String(process.env.${RESTART_MARK})); fetch && console.log('ran')"`);
  const r = spawnSync(process.execPath, [BIN, 'gates', '--base', 'main'], { cwd: root, encoding: 'utf8', env: proxied() });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(readFileSync(join(root, 'out/env.txt'), 'utf8'), 'undefined undefined');
  const [file] = evidenceIn(root);
  const text = readFileSync(join(root, '.sureship/state', file), 'utf8');
  assert.doesNotMatch(text, /UNDICI|experimental/);
});

test('behind a proxy, stopping the CLI by its process id stops the work, and the signal comes through', { skip: (!nodeUsesEnvProxy() || process.platform === 'win32') && 'needs a Node that uses the proxy, and POSIX signals' }, async () => {
  // the gate marks that it started, waits, then the CLI would write its evidence
  const root = gateRepo(`node -e "require('fs').writeFileSync('out/started', ''); setTimeout(() => {}, 2500)"`);
  const child = spawn(process.execPath, [BIN, 'gates', '--base', 'main'], { cwd: root, env: proxied(), stdio: 'ignore' });
  for (let i = 0; i < 200 && !existsSync(join(root, 'out/started')); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(join(root, 'out/started')), 'the gate started');
  child.kill('SIGTERM');
  const [code, signal] = await new Promise((r) => child.on('close', (c, s) => r([c, s])));
  assert.equal(signal, 'SIGTERM', `ended with ${code}`);
  await new Promise((r) => setTimeout(r, 4000));
  assert.deepEqual(evidenceIn(root), [], 'the restarted CLI stopped too, so it wrote no evidence after the gate');
});
