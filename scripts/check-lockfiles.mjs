import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { parse as toml } from 'smol-toml';

export function parsePnpmLock(source) {
  const documents = parseAllDocuments(source).map((document) => {
    if (document.errors.length) throw document.errors[0];
    return document.toJSON();
  });
  return { project: documents.at(-1), environment: documents.length > 1 ? documents[0] : undefined };
}

// Caret ranges follow npm: ^X.Y.Z keeps the major, ^0.Y.Z keeps the minor, and ^0.0.Z allows only Z.
export function satisfiesCaret(version, range) {
  const base = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range)?.slice(1).map(Number);
  const actual = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  if (!base || !actual) return false;
  const fixed = base[0] > 0 ? 1 : base[1] > 0 ? 2 : 3;
  if (base.slice(0, fixed).some((part, index) => part !== actual[index])) return false;
  for (let index = fixed; index < 3; index++) if (actual[index] !== base[index]) return actual[index] > base[index];
  return true;
}

export function validateLocks(pkg, manifest, { project: js, environment }, native) {
  assert.equal(js.lockfileVersion, '9.0', 'Use the pinned pnpm lockfile format.');
  assert.equal(environment?.lockfileVersion, '9.0', 'Missing pnpm environment lockfile.');
  const manager = environment.importers?.['.']?.packageManagerDependencies?.pnpm;
  const managerVersion = pkg.packageManager.split('@')[1];
  assert.equal(manager?.specifier, managerVersion, 'pnpm manifest/lock drift');
  assert.equal(manager?.version, managerVersion, 'pnpm resolution drift');
  for (const section of ['dependencies', 'devDependencies']) {
    const resolved = js.importers?.['.']?.[section];
    assert.deepEqual(
      Object.keys(resolved ?? {}).sort(),
      Object.keys(pkg[section]).sort(),
      `${section} lock entries differ`,
    );
    for (const [name, range] of Object.entries(pkg[section])) {
      assert.match(range, /^\^\d+\.\d+\.\d+$/, `Write ${name} as a caret range such as ^X.Y.Z.`);
      assert.equal(resolved[name].specifier, range, `${name} manifest/lock drift`);
      assert.ok(satisfiesCaret(resolved[name].version.split('(')[0], range), `${name} resolution drift`);
    }
  }
  const constraint = manifest.dependencies.ai;
  assert.match(constraint, /^=\d+\.\d+\.\d+$/, 'The Rust AI crate must have an exact tested constraint.');
  const version = constraint.slice(1);
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 0 || minor > 7 || (minor === 7 && patch >= 2), 'Rust ai >=0.7.2 is required.');
  assert.equal(native.package.find((item) => item.name === 'ai')?.version, version, 'Rust AI resolution drift');
  assert.equal(native.package.find((item) => item.name === 'support')?.version, pkg.version);
  // Compare resolved versions: the JavaScript manifest holds ranges, while Tauri needs matching minors.
  const minorOf = (version) => version.split('(')[0].split('.').slice(0, 2).join('.');
  const tauri = minorOf(native.package.find((item) => item.name === 'tauri').version);
  const imports = js.importers['.'];
  assert.equal(minorOf(imports.dependencies['@tauri-apps/api'].version), tauri, 'Tauri JS/Rust minor versions differ.');
  assert.equal(
    minorOf(imports.devDependencies['@tauri-apps/cli'].version),
    tauri,
    'Tauri CLI/Rust minor versions differ.',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    const read = (path) => readFileSync(join(root, path), 'utf8');
    validateLocks(
      JSON.parse(read('package.json')),
      toml(read('src-tauri/Cargo.toml')),
      parsePnpmLock(read('pnpm-lock.yaml')),
      toml(read('src-tauri/Cargo.lock')),
    );
    console.log(
      'Lock manifests match; exact AI and Tauri compatibility contracts passed. Frozen installs and locked Cargo checks validate the complete dependency graphs.',
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
