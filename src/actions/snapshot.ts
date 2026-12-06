// Git snapshots of an agent's project, so work can be recovered after an incident.
//
// A snapshot is a commit object stored under refs/agent-fuse/snapshots/…, never on a branch.
// It is built with a temporary copy of the index, so:
// - the working tree, the real index, HEAD and branches are untouched;
// - git never takes the real index lock (GIT_OPTIONAL_LOCKS=0, GIT_INDEX_FILE=<temp>);
// - untracked files are included, ignored files are not.
// Limits keep it cheap: files over `maxFile`, more than `maxTotal` bytes in all, files that
// are only placeholders for cloud storage (size > 0 but no blocks on disk) are left out,
// and the snapshot is marked partial. Folders under excluded roots (by real path, so
// symlinks into ~/Library count) and the home folder itself are never snapshotted.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SnapshotInfo } from '../core/types.ts';

export interface SnapshotOptions {
  label: string;
  /** Commit message details (session, rule). */
  note?: string;
  maxFile: number;
  maxTotal: number;
  maxFiles: number;
  /** Snapshots kept per repository. */
  keep: number;
  /** Never snapshot repositories under these folders. */
  exclude: string[];
  /** Skip when the disk has less free space than this (bytes). */
  minFree: number;
  home?: string;
}

export const SNAPSHOT_DEFAULTS: Omit<SnapshotOptions, 'label'> = {
  maxFile: 20 * 1024 * 1024,
  maxTotal: 200 * 1024 * 1024,
  maxFiles: 5000,
  keep: 30,
  exclude: [path.join(os.homedir(), 'Library')],
  minFree: 2 * 1024 * 1024 * 1024,
};

export type SnapshotResult = (SnapshotInfo & { reused: boolean }) | { skipped: string };

const REFS = 'refs/agent-fuse/snapshots';

function git(args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...opts.env },
        timeout: 60_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function diskFree(dir: string): number | undefined {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

/** Why this folder must not be snapshotted, if it must not. */
export function excludedReason(top: string, exclude: string[], home = os.homedir()): string | undefined {
  const r = real(top);
  if (r === real(home) || inside(real(home), r)) return 'the repository is the home folder (or contains it)';
  for (const e of exclude) if (inside(r, real(e))) return `under an excluded folder (${e})`;
  return undefined;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'snapshot';
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Snapshot the git repository that contains `dir`. Never throws. */
export async function gitSnapshot(dir: string, opts: Partial<SnapshotOptions> & { label: string }): Promise<SnapshotResult> {
  const o = { ...SNAPSHOT_DEFAULTS, ...opts };
  let tmpIndex: string | undefined;
  try {
    let top: string;
    try {
      top = (await git(['rev-parse', '--show-toplevel'], { cwd: dir })).trim();
    } catch {
      return { skipped: 'not a git repository' };
    }
    const why = excludedReason(top, o.exclude, o.home);
    if (why) return { skipped: why };
    const free = diskFree(top);
    if (free !== undefined && free < o.minFree) return { skipped: 'too little free disk space' };

    const gitDir = (await git(['rev-parse', '--absolute-git-dir'], { cwd: top })).trim();
    let head: string | undefined;
    try {
      head = (await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: top })).trim() || undefined;
    } catch {
      head = undefined; // no commits yet
    }

    tmpIndex = path.join(os.tmpdir(), `agent-fuse-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const realIndex = path.join(gitDir, 'index');
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex, GIT_LITERAL_PATHSPECS: '1' };

    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { cwd: top, env });
    const entries = status.split('\0').filter(Boolean);
    let partial = entries.length > o.maxFiles;
    let total = 0;
    const take: string[] = [];
    for (const e of entries.slice(0, o.maxFiles)) {
      const xy = e.slice(0, 2);
      const rel = e.slice(3);
      if (xy.includes('D')) {
        take.push(rel); // a deletion costs nothing
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(path.join(top, rel));
      } catch {
        take.push(rel);
        continue;
      }
      if (st.isSymbolicLink()) {
        take.push(rel);
        continue;
      }
      if (!st.isFile()) continue;
      // A cloud placeholder (iCloud "optimised storage"): reading it would download it.
      if (st.size > 0 && st.blocks === 0) {
        partial = true;
        continue;
      }
      if (st.size > o.maxFile || total + st.size > o.maxTotal) {
        partial = true;
        continue;
      }
      total += st.size;
      take.push(rel);
    }
    if (take.length) {
      await git(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd: top, env, input: take.join('\0') });
    }
    const tree = (await git(['write-tree'], { cwd: top, env })).trim();

    // Nothing new since the last snapshot: point at that one.
    const last = (await git(['for-each-ref', '--sort=-creatordate', '--count=1', '--format=%(refname) %(objectname)', REFS], { cwd: top })).trim();
    if (last) {
      const [ref, commit] = last.split(' ');
      const lastTree = (await git(['rev-parse', `${commit}^{tree}`], { cwd: top })).trim();
      if (lastTree === tree) return { repo: top, ref: ref!, commit: commit!, files: take.length, partial, at: Date.now(), reused: true };
    }

    const message = `agent-fuse snapshot: ${o.label}${o.note ? `\n\n${o.note}` : ''}${partial ? '\n\nPartial: some large or cloud-only files were left out.' : ''}`;
    const who = { GIT_AUTHOR_NAME: 'agent-fuse', GIT_AUTHOR_EMAIL: 'agent-fuse@localhost', GIT_COMMITTER_NAME: 'agent-fuse', GIT_COMMITTER_EMAIL: 'agent-fuse@localhost' };
    const commit = (await git(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message], { cwd: top, env: who })).trim();
    const ref = `${REFS}/${stamp()}-${slug(o.label)}`;
    await git(['update-ref', ref, commit], { cwd: top });

    // Keep the newest `keep`.
    const refs = (await git(['for-each-ref', '--sort=-creatordate', '--format=%(refname)', REFS], { cwd: top })).trim().split('\n').filter(Boolean);
    for (const old of refs.slice(o.keep)) await git(['update-ref', '-d', old], { cwd: top }).catch(() => {});

    return { repo: top, ref, commit, files: take.length, partial, at: Date.now(), reused: false };
  } catch (e) {
    return { skipped: `git failed: ${(e as Error).message.split('\n')[0]}` };
  } finally {
    if (tmpIndex) {
      fs.rmSync(tmpIndex, { force: true });
      fs.rmSync(`${tmpIndex}.lock`, { force: true });
    }
  }
}

export interface SnapshotListing {
  repo: string;
  snapshots: { ref: string; commit: string; date: string; subject: string }[];
}

/** Snapshots of the repository that contains `dir`, newest first. */
export async function listSnapshots(dir: string): Promise<SnapshotListing | undefined> {
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], { cwd: dir })).trim();
    const out = await git(['for-each-ref', '--sort=-creatordate', '--format=%(refname)%09%(objectname:short)%09%(creatordate:iso)%09%(subject)', REFS], { cwd: top });
    const snapshots = out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => {
        const [ref, commit, date, subject] = l.split('\t');
        return { ref: ref!, commit: commit!, date: date!, subject: subject ?? '' };
      });
    return { repo: top, snapshots };
  } catch {
    return undefined;
  }
}
