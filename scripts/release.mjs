#!/usr/bin/env node
// Everything a release needs besides the workflow. Nothing here creates a tag or publishes a file.
//
//   prepare                 First job: version, tag, changelog, signing plan and release notes
//   compile [target]        Compile without any secret
//   bundle [target]         macOS: assemble the app without a signature
//   baseline [target]       macOS: compare the signing plan with the last release
//   pack [target]           Sign and pack into src-tauri/target/release-files
//   forget-keys             macOS: delete the temporary keychain and key files
//   try [target]            Start the finished files. On Windows this installs them, so only on GitHub
//   containers [target]     Linux: start the AppImage on Debian, Fedora and a RHEL-compatible system
//   collect <folder>        Compare a folder with the files of a release and write SHA256SUMS
//   check <folder>          Compare a folder with the files, the list and the proofs of a release
//   ready                   Whether the version, the changelog and the commit allow a tag
//   package                 compile, bundle, pack and try for this computer, without any secret
//
// MACOS_PLAN, MACOS_NOTARY and WINDOWS_PLAN hold the decision of the first job.
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PROGRAM,
  TARGETS,
  crossArguments,
  filesFolder,
  hostTarget,
  root,
  run,
  takeSecrets,
  tauri,
} from './release/project.mjs';
import { checkFolder, collect } from './release/files.mjs';
import { prepare } from './release/prepare.mjs';
import { readyForTag } from './release/version.mjs';
import * as linux from './release/linux.mjs';
import * as macos from './release/macos.mjs';
import * as windows from './release/windows.mjs';

const { MACOS_PLAN = 'ad-hoc', MACOS_NOTARY = '', WINDOWS_PLAN = 'none' } = process.env;

function chosen(argument) {
  const target = argument ?? hostTarget();
  if (!TARGETS[target]) throw new Error(`${target} is not one of ${Object.keys(TARGETS).join(', ')}.`);
  return target;
}

const system = (target) => target.split('-')[0];
const only = (os, action) => (argument) => {
  const target = chosen(argument);
  if (system(target) !== os) throw new Error(`This step exists only for ${os}.`);
  return action(target);
};

function compile(argument) {
  const cross = crossArguments(chosen(argument));
  // The cache may bring dependencies, but never the program itself.
  if (process.env.GITHUB_ACTIONS)
    run('cargo', ['clean', '--manifest-path', 'src-tauri/Cargo.toml', '--release', '--package', PROGRAM, ...cross]);
  tauri(['build', '--no-bundle', ...cross, '--', '--locked']);
}

function pack(argument) {
  const target = chosen(argument);
  const env = takeSecrets();
  return {
    macos: () => macos.pack(target, { plan: MACOS_PLAN, notary: MACOS_NOTARY, env }),
    linux: () => linux.pack(target),
    windows: () => windows.pack(target, { plan: WINDOWS_PLAN, env }),
  }[system(target)]();
}

function tryFiles(argument) {
  const target = chosen(argument);
  return {
    macos: () => macos.trial(target, MACOS_PLAN),
    linux: () => linux.trial(target),
    windows: () => windows.trial(target, WINDOWS_PLAN),
  }[system(target)]();
}

function folderOf(argument) {
  if (!argument) throw new Error('Name the folder with the files.');
  return resolve(argument);
}

const commands = {
  prepare: () => prepare(join(root, 'src-tauri/target/release-notes')),
  compile,
  bundle: only('macos', macos.bundle),
  baseline: only('macos', (target) => macos.baseline(target, MACOS_PLAN)),
  pack,
  'forget-keys': macos.forgetKeys,
  try: tryFiles,
  containers: only('linux', (target) => linux.containers(target)),
  collect: (folder) => collect(folderOf(folder)),
  check: (folder) => checkFolder(folderOf(folder), { signed: true }),
  ready: () => console.log(`${readyForTag()} is ready for its tag.`),
  async package() {
    const target = hostTarget();
    rmSync(filesFolder, { recursive: true, force: true });
    compile();
    if (system(target) === 'macos') macos.bundle(target);
    await pack();
    if (system(target) !== 'windows') await tryFiles();
    checkFolder(filesFolder, { targets: [target] });
    console.log(`The files are in ${filesFolder}. Nothing was published.`);
  },
};

const [command, argument, ...rest] = process.argv.slice(2);
try {
  if (!Object.hasOwn(commands, command ?? '') || rest.length)
    throw new Error(`Usage: node scripts/release.mjs <${Object.keys(commands).join(' | ')}> [target or folder]`);
  await commands[command](argument);
} catch (error) {
  for (const line of error.message.split('\n'))
    console.error(process.env.GITHUB_ACTIONS && line.trim() ? `::error::${line}` : line);
  process.exitCode = 1;
}
