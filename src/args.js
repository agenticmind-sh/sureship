// A tiny argument parser: positionals plus --flag, --key value and --key=value.
export function parseArgs(argv, { boolean = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (eq !== -1) out[key] = a.slice(eq + 1);
      else if (boolean.includes(key) || argv[i + 1] === undefined || argv[i + 1].startsWith('--')) out[key] = true;
      else out[key] = argv[++i];
    } else {
      out._.push(a);
    }
  }
  return out;
}

export function prNumber(value) {
  const s = String(value ?? '').replace(/^#/, '').replace(/.*\/pull\//, '').replace(/\/.*$/, '');
  if (!/^[1-9]\d*$/.test(s)) throw new Error(`a pull request number is required (got "${value ?? ''}")`);
  return Number(s);
}
