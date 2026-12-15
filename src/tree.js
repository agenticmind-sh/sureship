// Read project files either from the working tree or from one exact commit.
// Gates that guard a pull request read its files at the pull request's head commit, so what
// they check is what will be merged, not whatever happens to be checked out.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, isAbsolute, normalize, sep, posix } from 'node:path';

/** Refuses an absolute path or one that climbs out of the project. Returns it in posix form. */
export function insideProject(rel) {
  const s = String(rel ?? '');
  if (!s || isAbsolute(s) || posix.isAbsolute(s) || normalize(s).split(sep).includes('..') || s.split('/').includes('..')) {
    throw new Error(`"${s}" must be a path inside the project`);
  }
  return s.split(sep).join('/');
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
        const file = join(root, insideProject(rel));
        if (!existsSync(file) && !isLink(file)) return null;
        const st = lstatSync(file);
        if (!st.isFile()) throw new Error(`${rel} is not a plain file (a link or a folder), so Sureship won't read it`);
        return readFileSync(file);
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

function isLink(file) {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

export function digestOf(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}
