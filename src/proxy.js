// Reaching GitHub through a web proxy. Node's built-in fetch ignores HTTPS_PROXY unless Node was
// started with NODE_USE_ENV_PROXY=1 (Node 22.21 and newer, and 24 and newer). Behind a proxy that
// every connection must go through, each GitHub call then fails or times out with no word about
// the proxy. So the CLI starts itself again with NODE_USE_ENV_PROXY=1 when a proxy is set, and an
// older Node gets a message that names the proxy and the Node version that can use it.

const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];

/** The proxy variable that is set, if any. */
export function proxyVar(env = process.env) {
  return PROXY_VARS.find((k) => typeof env[k] === 'string' && env[k].trim() !== '') || null;
}

/** Whether this Node's fetch can use the proxy variables (NODE_USE_ENV_PROXY). */
export function nodeUsesEnvProxy(version = process.versions.node) {
  const [major, minor] = String(version).split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

/** The variable the CLI sets on itself when it starts again, so it can take both off for gates. */
export const RESTART_MARK = 'SURESHIP_PROXY_RESTART';

/**
 * Whether the person or the system already chose: NODE_USE_ENV_PROXY set to anything (0 turns
 * the proxy off for Node), or --use-env-proxy in NODE_OPTIONS.
 */
function proxyChoiceMade(env) {
  return env.NODE_USE_ENV_PROXY !== undefined || /(^|\s)--use-env-proxy(\s|=|$)/.test(env.NODE_OPTIONS || '');
}

/** Whether the CLI should start itself again so that fetch goes through the proxy. */
export function needsProxyRestart(env = process.env, version = process.versions.node) {
  return Boolean(proxyVar(env)) && !proxyChoiceMade(env) && nodeUsesEnvProxy(version);
}

/**
 * The environment for a project's own commands (gates). When the CLI turned the proxy on for
 * itself, that choice stays Sureship's: the project's build and tests run with the environment
 * the person gave, as they do when run by hand.
 */
export function commandEnv(env = process.env) {
  if (!env[RESTART_MARK]) return env;
  const out = { ...env };
  delete out[RESTART_MARK];
  delete out.NODE_USE_ENV_PROXY;
  return out;
}

/** A line to add to a failed GitHub call's error when a proxy is set that fetch isn't using. */
export function proxyHint(env = process.env, version = process.versions.node) {
  const name = proxyVar(env);
  if (!name) return null;
  if (env.NODE_USE_ENV_PROXY === '0') return null; // the person turned it off
  if (proxyChoiceMade(env) && nodeUsesEnvProxy(version)) return null;
  if (!nodeUsesEnvProxy(version)) {
    return `${name} is set, but Node ${version} can't send Sureship's requests through a proxy: use Node 22.21 or newer, or Node 24 or newer`;
  }
  return `${name} is set, but Node isn't using it: run with NODE_USE_ENV_PROXY=1`;
}
