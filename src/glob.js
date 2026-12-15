// Minimal glob matching for repo paths. Supports `**` (any number of folders),
// `*` (anything but `/`), `?` (one character but `/`) and `{a,b}` alternatives.
// Paths always use forward slashes and are relative to the repo root.

const cache = new Map();

export function globToRegExp(glob) {
  if (cache.has(glob)) return cache.get(glob);
  let re = '';
  let i = 0;
  let inGroup = false;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more folders; a bare `**` matches anything.
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      inGroup = true;
      re += '(?:';
    } else if (c === '}' && inGroup) {
      inGroup = false;
      re += ')';
    } else if (c === ',' && inGroup) {
      re += '|';
    } else if ('\\^$.|+()[]'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
    i += 1;
  }
  const compiled = new RegExp('^' + re + '$');
  cache.set(glob, compiled);
  return compiled;
}

export function matches(path, glob) {
  return globToRegExp(glob).test(path.replace(/^\.\//, ''));
}

export function matchesAny(path, globs) {
  return (globs || []).some((g) => matches(path, g));
}

/** Files from `files` that match at least one of `globs`. */
export function filterFiles(files, globs) {
  return files.filter((f) => matchesAny(f, globs));
}
