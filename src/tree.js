// Read project files either from the working tree or from one exact commit.
// Gates that guard a pull request read its files at the pull request's head commit, so what
// they check is what will be merged, not whatever happens to be checked out.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, mkdirSync, openSync, writeFileSync, closeSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, isAbsolute, normalize, sep, posix } from 'node:path';

/** Refuses an absolute path or one that climbs out of the project. Returns it in posix form. */
export function insideProject(rel) {
  const s = String(rel ?? '');
  if (!s || isAbsolute(s) || posix.isAbsolute(s) || normalize(s).split(sep).includes('..') || s.split('/').includes('..')) {
    throw new Error(`"${s}" must be a path inside the project`);
  }
  return s.split(sep).join('/');
}

/**
 * Where `rel` is under root, checked part by part: every folder on the way must be a plain
 * folder and the file a plain file, never a link, because a link could point anywhere.
 * Returns the full path, or null when something on the way does not exist yet.
 */
export function plainFile(root, rel) {
  const parts = insideProject(rel).split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    const here = parts.slice(0, i + 1).join('/');
    if (st.isSymbolicLink()) throw new Error(`${rel} is not a plain file (${here} is a link), so Sureship won't read or write it`);
    if (i < parts.length - 1 && !st.isDirectory()) throw new Error(`${rel} is not a plain file (${here} is not a folder), so Sureship won't read or write it`);
    if (i === parts.length - 1 && !st.isFile()) throw new Error(`${rel} is not a plain file (a link or a folder), so Sureship won't read or write it`);
  }
  return cur;
}

/** A project file as text, or null when it isn't there. Refuses links on the way. */
export function readPlainText(root, rel) {
  const file = plainFile(root, rel);
  return file ? readFileSync(file, 'utf8') : null;
}

/** Write a project file, making its folders. Refuses to write through a link. */
export function writePlainText(root, rel, text, { exclusive = false } = {}) {
  const file = plainFile(root, rel) || join(root, insideProject(rel));
  mkdirSync(dirname(file), { recursive: true });
  plainFile(root, rel); // the folders just made are plain; a link that appeared meanwhile is refused
  // O_NOFOLLOW: a link put in place of the file after the check is refused, not followed
  let fd;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | (exclusive ? constants.O_EXCL : constants.O_TRUNC) | (constants.O_NOFOLLOW ?? 0), 0o644);
  } catch (e) {
    if (e.code === 'EEXIST') throw Object.assign(new Error(`${rel} already exists`), { code: 'EEXIST' });
    if (e.code === 'ELOOP') throw new Error(`${rel} is not a plain file (a link), so Sureship won't read or write it`);
    throw e;
  }
  try {
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return file;
}

function gitBuf(args, cwd) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}

export function hasCommit(root, sha) {
  if (!/^[0-9a-f]{7,64}$/.test(String(sha ?? ''))) return false;
  try {
    gitBuf(['cat-file', '-e', `${sha}^{commit}`], root);
    return true;
  } catch {
    return false;
  }
}

/**
 * A reader for the project. `ref` null reads the working tree; a commit sha reads that commit.
 * read(rel) returns a Buffer, or null when there is no such file. A symlink or a folder where a
 * file should be is refused, because it could point anywhere.
 */
export function projectTree(root, ref = null) {
  if (!ref) {
    return {
      root,
      ref: null,
      read(rel) {
        const file = plainFile(root, rel);
        return file ? readFileSync(file) : null;
      },
      dirs(rel) {
        const dir = join(root, insideProject(rel));
        if (!existsSync(dir)) return [];
        return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      },
      files(rel) {
        const dir = join(root, insideProject(rel));
        if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return [];
        return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort();
      },
    };
  }
  if (!hasCommit(root, ref)) throw new Error(`commit ${String(ref).slice(0, 7)} is not in this clone`);
  return {
    root,
    ref,
    read(rel) {
      const p = insideProject(rel);
      let type;
      try {
        type = gitBuf(['cat-file', '-t', `${ref}:${p}`], root).toString().trim();
      } catch {
        return null;
      }
      if (type !== 'blob') throw new Error(`${rel} is not a plain file at ${String(ref).slice(0, 7)}, so Sureship won't read it`);
      const mode = gitBuf(['ls-tree', ref, '--', p], root).toString().split(/\s/)[0];
      if (mode === '120000') throw new Error(`${rel} is a link at ${String(ref).slice(0, 7)}, so Sureship won't read it`);
      return gitBuf(['cat-file', 'blob', `${ref}:${p}`], root);
    },
    dirs(rel) {
      const p = insideProject(rel).replace(/\/$/, '');
      let out;
      try {
        out = gitBuf(['ls-tree', '-d', '--name-only', `${ref}:${p}`], root).toString();
      } catch {
        return [];
      }
      return out.split('\n').filter(Boolean);
    },
    files(rel) {
      const p = insideProject(rel).replace(/\/$/, '');
      let out;
      try {
        out = gitBuf(['ls-tree', `${ref}:${p}`], root).toString();
      } catch {
        return [];
      }
      // "<mode> <type> <sha>\t<name>": plain files only, never links
      return out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [meta, name] = line.split('\t');
          const [mode, type] = meta.split(' ');
          return type === 'blob' && mode !== '120000' ? name : null;
        })
        .filter(Boolean)
        .sort();
    },
  };
}

/**
 * What is at a project path, at commit `ref` or in the working tree when ref is null:
 * 'file', 'dir', 'link' (never followed), 'submodule' (at a commit), or null when nothing is there.
 */
export function pathKind(root, rel, ref = null) {
  const p = insideProject(rel).replace(/\/+$/, '');
  if (!p) return 'dir';
  if (!ref) {
    // every step on the way, so a link part-way never leads outside the project
    let cur = root;
    let st = null;
    for (const part of p.split('/')) {
      cur = join(cur, part);
      try {
        st = lstatSync(cur);
      } catch {
        return null;
      }
      if (st.isSymbolicLink()) return 'link';
    }
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
  }
  let out;
  try {
    // -z: names come back as they are, never quoted; the path is matched literally, never as a pattern
    out = gitBuf(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', ref, '--', p], root).toString('utf8');
  } catch {
    return null;
  }
  const entry = out.split('\0').find((l) => l.slice(l.indexOf('\t') + 1) === p);
  if (!entry) return null;
  const [mode, type] = entry.slice(0, entry.indexOf('\t')).split(' ');
  if (mode === '120000') return 'link';
  if (mode === '160000') return 'submodule';
  return type === 'tree' ? 'dir' : type === 'blob' ? 'file' : null;
}

export function digestOf(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}
