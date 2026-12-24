// The one list of files that a release contains. The workflow, make package and the tests compare a folder with it.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TARGETS, fileName, sha256, version } from './project.mjs';

export const LIST = 'SHA256SUMS';
const PROOF = '.sigstore.json';

/** Every file of a version without its list and its proofs. */
export const packages = (of = version, targets = Object.keys(TARGETS)) =>
  targets.flatMap((target) => TARGETS[target].endings.map((ending) => fileName(target, ending, of))).sort();

/** Refuses a missing, an additional, a wrongly named and an empty file. `signed` also expects the list and all proofs. */
export function checkFolder(folder, { of = version, targets, signed = false } = {}) {
  const expected = packages(of, targets);
  if (signed) expected.push(LIST, ...[...expected, LIST].map((name) => name + PROOF));
  const found = readdirSync(folder);
  const problems = [
    ...expected.filter((name) => !found.includes(name)).map((name) => `missing: ${name}`),
    ...found.filter((name) => !expected.includes(name)).map((name) => `not part of a release: ${name}`),
    ...found
      .filter((name) => expected.includes(name))
      .filter((name) => !statSync(join(folder, name)).isFile() || statSync(join(folder, name)).size === 0)
      .map((name) => `empty or not a file: ${name}`),
  ];
  if (problems.length) throw new Error(`The files of ${of} are not complete.\n${problems.join('\n')}`);
  if (signed) checkList(folder, packages(of, targets));
  return expected.sort();
}

function checkList(folder, names) {
  const wanted = names.map((name) => line(folder, name)).join('');
  if (readFileSync(join(folder, LIST), 'utf8') !== wanted) throw new Error(`${LIST} does not describe these files.`);
}

const line = (folder, name) => `${sha256(readFileSync(join(folder, name)))}  ${name}\n`;

/** Checks the folder and writes the list in the format of sha256sum. */
export function collect(folder) {
  const names = checkFolder(folder);
  writeFileSync(join(folder, LIST), names.map((name) => line(folder, name)).join(''));
  console.log(`${names.length} files are complete.\n${readFileSync(join(folder, LIST), 'utf8')}`);
}
