// The first job of the workflow. It stops a bad release before anything is built.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPOSITORY, capture, notice, output, warning } from './project.mjs';
import { DESCRIPTIONS, choose, present } from './plan.mjs';
import { STABLE, changes, higherThanAll, oneVersion } from './version.mjs';
import { releaseNotes } from './notes.mjs';

/** The versions of all published stable releases. */
export function publishedVersions(repository = process.env.GITHUB_REPOSITORY || REPOSITORY) {
  const filter = '.[] | select((.draft or .prerelease) | not) | .tag_name';
  const tags = output('gh', ['api', '--paginate', `repos/${repository}/releases?per_page=100`, '--jq', filter]);
  return tags
    .split('\n')
    .filter((tag) => tag.startsWith('v') && STABLE.test(tag.slice(1)))
    .map((tag) => tag.slice(1));
}

/** Only a pushed tag releases. A manual run can select a tag as well, so the ref alone says nothing. */
export const isRelease = (env = process.env) =>
  env.GITHUB_EVENT_NAME === 'push' && (env.GITHUB_REF ?? '').startsWith('refs/tags/');

function problems(version, env) {
  const found = [];
  const tag = env.GITHUB_REF_NAME ?? '';
  if (!tag.startsWith('v') || !STABLE.test(tag.slice(1)))
    found.push(`${tag} is not a tag of the form v1.2.3 without leading zeros and without a suffix.`);
  else if (tag !== `v${version}`) found.push(`The tag ${tag} does not name version ${version} of the files.`);
  const branch = `origin/${env.DEFAULT_BRANCH || 'main'}`;
  if (!capture('git', ['merge-base', '--is-ancestor', env.GITHUB_SHA || 'HEAD', branch]).ok)
    found.push(`The commit is not on ${branch}.`);
  if (!higherThanAll(version, publishedVersions()))
    found.push(`${version} is not higher than every published stable release.`);
  if (!changes(version)) found.push(`CHANGELOG.md has no section "## [${version}]" with content.`);
  return found;
}

export function prepare(folder, env = process.env) {
  const version = oneVersion();
  const release = isRelease(env);
  const found = problems(version, env);
  if (release && found.length) throw new Error(found.join('\n'));
  for (const text of found) notice(`Dry run: ${text}`);

  const { notes, ...plan } = choose(present(env));
  for (const [level, text] of notes) (level === 'warning' ? warning : notice)(text);

  mkdirSync(folder, { recursive: true });
  const text = releaseNotes({
    version,
    changes: changes(version) || changes('Unreleased'),
    plan,
    repository: env.GITHUB_REPOSITORY || REPOSITORY,
  });
  writeFileSync(join(folder, 'notes.md'), text);

  const outputs = { version, ...plan };
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines.join(''));
  const summary = `## Support ${version}${release ? '' : ' (dry run, publishes nothing)'}

| Platform | Signature besides Sigstore |
| --- | --- |
| macOS | ${plan.macos}${plan.notary ? ` with the ${plan.notary}` : ''}: ${DESCRIPTIONS[plan.macos]} |
| Windows | ${plan.windows}: ${DESCRIPTIONS[plan.windows]} |
| Linux | none |
`;
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  return outputs;
}
