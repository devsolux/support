// A copy of the task runner in a folder of its own, with stand-ins that only record how they were called.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'support path with spaces '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ['scripts/release', 'src-tauri', 'bin', 'toolchain'])
    mkdirSync(join(dir, sub), { recursive: true });
  for (const path of [
    'Makefile',
    'scripts/tasks.mjs',
    'scripts/check-node.mjs',
    'scripts/release/project.mjs',
    'scripts/release/version.mjs',
    'CHANGELOG.md',
    '.npmrc',
    'package.json',
    'rust-toolchain.toml',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'src-tauri/Cargo.lock',
    'src-tauri/Cargo.toml',
    'src-tauri/tauri.conf.json',
  ])
    copyFileSync(join(root, path), join(dir, path));
  writeFileSync(join(dir, '.node-version'), process.versions.node);
  writeFileSync(
    join(dir, 'fake.mjs'),
    `
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [name,...args]=process.argv.slice(2);
const pinned=process.env.FAKE_PINNED==='1';
if(name==='rustup'){
  appendFileSync(process.env.FAKE_LOG, name+' '+args.join(' ')+' auto='+process.env.RUSTUP_AUTO_INSTALL+'\\n');
  if(!process.env.FAKE_RUSTUP_CARGO) process.exit(1);
  console.log(process.env.FAKE_RUSTUP_CARGO);
  process.exit(0);
}
if(args[0]==='--version'&&process.env.FAKE_MISSING===name)process.exit(127);
if(args[0]==='--version') { console.log(name==='pnpm'?JSON.parse(readFileSync('package.json','utf8')).packageManager.split('@')[1]:name+' '+(pinned?'1.101.0':process.env.FAKE_RUST_VERSION??'1.101.0')+' (test)');process.exit(0); }
appendFileSync(process.env.FAKE_LOG, (pinned?'pinned ':'')+name+' '+args.join(' ')+'\\n');
if(process.env.FAIL_STEP===name+' '+args.join(' '))process.exit(7);
if(name==='docker'&&args[1]==='ls')console.log((args[0]==='volume'?process.env.FAKE_DOCKER_VOLUMES:process.env.FAKE_DOCKER_IMAGES)??'');
if(name==='pnpm'&&args[0]==='outdated') { console.log('{"vue":{"current":"3.0.0","latest":"4.0.0"}}');process.exit(1); }
if(name==='cargo'&&args[0]==='update')console.error('   Unchanged ai v0.7.2 (available: v0.8.0)');
if(name==='gh')console.log('v99.0.0');
if(name==='pnpm'&&args.includes('--lockfile-only'))writeFileSync('pnpm-lock.yaml','candidate\\n');
if(name==='cargo'&&args[0]==='generate-lockfile')writeFileSync('src-tauri/Cargo.lock','candidate\\n');
if(process.env.DRIFT_STEP===name+' '+args.join(' '))appendFileSync('pnpm-lock.yaml','\\n');
if(name==='pnpm'&&args[0]==='install') {
  if(process.env.EMPTY_INSTALL==='true') process.exit(0);
  mkdirSync('node_modules/.bin',{recursive:true});
  for(const bin of ['vite','tauri','vue-tsc','eslint','prettier','vitest','playwright']) writeFileSync(join('node_modules/.bin',bin+(process.platform==='win32'?'.cmd':'')),'test');
}
`,
  );
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const pnpm = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager.split('@')[1];
  const tool = (folder, name, pinned) => {
    const windows = process.platform === 'win32';
    writeFileSync(
      join(dir, folder, name + (windows ? '.cmd' : '')),
      windows
        ? `@set "FAKE_PINNED=${pinned}"\r\n@"${process.execPath}" "${join(dir, 'fake.mjs')}" ${name} %*\r\n`
        : // Answering --version here saves a Node process for each of the many tool checks.
          `#!/bin/sh
if [ "$1" = --version ]; then
  if [ "$FAKE_MISSING" = ${name} ]; then exit 127; fi
  echo "${name === 'pnpm' ? pnpm : `${name} ${pinned ? '1.101.0' : '${FAKE_RUST_VERSION:-1.101.0}'} (test)`}"
  exit 0
fi
FAKE_PINNED=${pinned} exec ${quote(process.execPath)} ${quote(join(dir, 'fake.mjs'))} ${name} "$@"\n`,
      { mode: 0o755 },
    );
  };
  for (const name of [
    'pnpm',
    'cargo',
    'rustc',
    'rustup',
    'gitleaks',
    'trivy',
    'actionlint',
    'zizmor',
    'cargo-audit',
    'docker',
    'gh',
    'pre-commit',
    'launchctl',
  ])
    tool('bin', name, 0);
  for (const name of ['cargo', 'rustc']) tool('toolchain', name, 1);
  const log = join(dir, 'calls');
  const env = {
    ...process.env,
    PATH: `${join(dir, 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`,
    FAKE_LOG: log,
  };
  const run = (args, extra = {}) =>
    spawnSync('make', args, { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
  // Hook-only tasks are not Make targets, so the commit hook calls the task runner directly.
  const task = (args, extra = {}) =>
    spawnSync(process.execPath, ['scripts/tasks.mjs', ...args], {
      cwd: dir,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 120_000,
    });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  return { dir, run, task, calls };
}
