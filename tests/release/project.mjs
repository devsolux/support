// A small copy of this project with stand-ins for the programs that need an account, a certificate or a network.
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packages } from '../../scripts/release/files.mjs';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function folder(t) {
  const path = mkdtempSync(join(tmpdir(), 'support release '));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** The files of a release, each with content of its own. */
export function fill(path, names = packages()) {
  mkdirSync(path, { recursive: true });
  for (const name of names) writeFileSync(join(path, name), `content of ${name}\n`);
  return path;
}

/** Programs that a test controls. Each one is a script and can append its arguments to $CALLS. */
export function standIns(path, programs) {
  const bin = join(path, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries(programs)) {
    const text = script.startsWith('#!') ? script : `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${script}\n`;
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  const calls = join(path, 'calls');
  writeFileSync(calls, '');
  return {
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      CALLS: calls,
      HOME: path,
      TMPDIR: process.env.TMPDIR ?? '/tmp',
    },
    calls: () => readFileSync(calls, 'utf8'),
  };
}

const SOURCES = [
  'scripts/release.mjs',
  'scripts/release',
  'package.json',
  'CHANGELOG.md',
  'src-tauri/tauri.conf.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/entitlements.plist',
];
const REPEATED = ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'];
export const current = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

/** Copies the release scripts into a repository of their own with the given version on its main branch. */
export function project(t, { version = '9.8.7', changelog = true, programs = {} } = {}) {
  const path = folder(t);
  for (const source of SOURCES) {
    mkdirSync(dirname(join(path, source)), { recursive: true });
    cpSync(join(root, source), join(path, source), { recursive: true });
  }
  const edit = (file, change) => writeFileSync(join(path, file), change(readFileSync(join(path, file), 'utf8')));
  for (const file of REPEATED)
    edit(file, (text) =>
      text
        .replace(`"version": "${current}"`, `"version": "${version}"`)
        .replace(
          new RegExp(`(name = "support"\\r?\\nversion = )"${current.replaceAll('.', '\\.')}"`),
          `$1"${version}"`,
        ),
    );
  writeFileSync(
    join(path, 'CHANGELOG.md'),
    `# Changelog\n\n${changelog ? `## [${version}] - 2026-12-24\n\n### Added\n\n- A synthetic change.\n\n` : ''}## [0.0.1]\n\n- Old.\n`,
  );
  const git = (...args) => {
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false'];
    const result = spawnSync('git', [...identity, '-c', 'tag.gpgSign=false', ...args], { cwd: path, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commit = (message = 'Synthetic commit') => {
    git('add', '--all', '--', ...SOURCES);
    git('commit', '--quiet', '--allow-empty', '--message', message);
  };
  git('init', '--quiet', '--initial-branch', 'main');
  commit();
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const tools = standIns(path, programs);
  const release = (args, env = {}) =>
    spawnSync(process.execPath, [join(path, 'scripts/release.mjs'), ...args], {
      cwd: path,
      env: { ...tools.env, RUNNER_TEMP: path, ...env },
      encoding: 'utf8',
      timeout: 120_000,
    });
  const written = (name) => (existsSync(join(path, name)) ? readFileSync(join(path, name), 'utf8') : '');
  return { path, git, commit, edit, release, written, version, calls: tools.calls };
}
