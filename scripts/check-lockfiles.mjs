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
    for (const [name, version] of Object.entries(pkg[section])) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `Pin ${name} to an exact reviewed version.`);
      assert.equal(resolved[name].specifier, version, `${name} manifest/lock drift`);
      assert.equal(resolved[name].version.split('(')[0], version, `${name} resolution drift`);
    }
  }
  const constraint = manifest.dependencies.ai;
  assert.match(constraint, /^=\d+\.\d+\.\d+$/, 'The Rust AI crate must have an exact tested constraint.');
  const version = constraint.slice(1);
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 0 || minor > 7 || (minor === 7 && patch >= 2), 'Rust ai >=0.7.2 is required.');
  assert.equal(native.package.find((item) => item.name === 'ai')?.version, version, 'Rust AI resolution drift');
  assert.equal(native.package.find((item) => item.name === 'support')?.version, pkg.version);
  const tauri = native.package.find((item) => item.name === 'tauri').version;
  assert.equal(
    tauri.split('.').slice(0, 2).join('.'),
    pkg.dependencies['@tauri-apps/api'].split('.').slice(0, 2).join('.'),
    'Tauri JS/Rust minor versions differ.',
  );
  assert.equal(
    pkg.devDependencies['@tauri-apps/cli'].split('.').slice(0, 2).join('.'),
    tauri.split('.').slice(0, 2).join('.'),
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
