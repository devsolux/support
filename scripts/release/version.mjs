// The rules for a version. make release-check applies them before the tag exists, the workflow again after it.
// This runs without node_modules, so the two TOML files are read with patterns.
import { spawnSync } from 'node:child_process';
import { compareVersions, read, root } from './project.mjs';

export const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/** package.json is the source. The other three files repeat its version. */
export function versions(folder = root) {
  const first = (path, pattern) => pattern.exec(read(path, folder))?.[1];
  return {
    'package.json': JSON.parse(read('package.json', folder)).version,
    'src-tauri/tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json', folder)).version,
    'src-tauri/Cargo.toml': first('src-tauri/Cargo.toml', /^\[package\]\r?\n(?:[^[].*\r?\n)*?version = "([^"]+)"/m),
    'src-tauri/Cargo.lock': first('src-tauri/Cargo.lock', /^name = "support"\r?\nversion = "([^"]+)"/m),
  };
}

/** The version, if it has three numbers and every file repeats it. */
export function oneVersion(found = versions()) {
  const { 'package.json': version } = found;
  if (!STABLE.test(version)) throw new Error(`${version} is not a version of three numbers, such as 1.2.3.`);
  const other = Object.entries(found).filter(([, value]) => value !== version);
  if (other.length)
    throw new Error(
      `package.json says ${version}, but ${other.map(([file, value]) => `${file} says ${value}`).join(', ')}.`,
    );
  return version;
}

/** The text below the heading of a version, or undefined. */
export function changes(version, changelog = read('CHANGELOG.md')) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((text) => text.startsWith(`## [${version}]`));
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((text) => /^## |^\[[^\]]+\]: /.test(text));
  return rest
    .slice(0, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

export const higherThanAll = (version, published) => published.every((other) => compareVersions(version, other) > 0);

const SKIPS = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|^skip-checks:\s*true\s*$/im;

/** What has to be true before a tag may exist. Works offline with the tags of this clone. */
export function readyForTag(folder = root) {
  const git = (...args) => {
    const { status, stdout, stderr } = spawnSync('git', args, { cwd: folder, encoding: 'utf8' });
    if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    return stdout.trim();
  };
  const version = oneVersion(versions(folder));
  const tags = git('tag', '--list', 'v*')
    .split('\n')
    .map((tag) => tag.slice(1))
    .filter((tag) => STABLE.test(tag));
  if (!higherThanAll(version, tags))
    throw new Error(`${version} is not higher than every existing tag. A version is never used again.`);
  if (!changes(version, read('CHANGELOG.md', folder)))
    throw new Error(`CHANGELOG.md has no section "## [${version}]" with content.`);
  if (SKIPS.test(git('log', '-1', '--format=%B')))
    throw new Error('The commit message asks GitHub to skip its workflows, so the tag would start nothing.');
  return version;
}
