import assert from 'node:assert/strict';
import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFile(join(root, name), 'utf8');
const pkg = JSON.parse(await read('package.json'));
const config = JSON.parse(await read('src-tauri/tauri.conf.json'));
const cargo = await read('src-tauri/Cargo.toml');
assert.equal(pkg.name, 'support');
// package.json is the source of the version. scripts/check-lockfiles.mjs compares Cargo.lock with it.
assert.match(pkg.version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/, 'The version needs three numbers, such as 1.2.3.');
assert.equal(config.productName, 'Support');
assert.equal(config.version, pkg.version);
assert.equal(config.identifier, 'com.support.desktop');
assert.match(cargo, /name\s*=\s*"support"/);
assert.equal(/^\[package\]\r?\n(?:[^[].*\r?\n)*?version = "([^"]+)"/m.exec(cargo)?.[1], pkg.version);
// SoluxHub installs exactly these packages, and only its key in the registry tells it what is installed on Windows.
assert.deepEqual(config.bundle.targets, ['app', 'appimage', 'nsis']);
assert.equal(config.bundle.windows.nsis.installMode, 'currentUser');
const hooks = await read(`src-tauri/${config.bundle.windows.nsis.installerHooks}`);
for (const part of ['"Version" "${VERSION}"', '"Program" "$INSTDIR\\${MAINBINARYNAME}.exe"', 'DeleteRegKey HKCU'])
  assert.ok(hooks.includes(part), `The installer hooks miss ${part}.`);
assert.ok(config.app.enableGTKAppId, 'The Linux window must report the app ID.');
assert.match(cargo, /^ai\s*=\s*"=\d+\.\d+\.\d+"/m);
assert.equal(pkg.scripts.dev, 'vite');
assert.equal(config.build.beforeDevCommand, 'pnpm dev');
assert.equal(config.build.devUrl, 'http://localhost:1420');
assert.equal(pkg.scripts['desktop:dev'], 'tauri dev -- --locked');
assert.equal(pkg.engines.node, '>=24.0.0');
assert.equal(config.app.windows.length, 1);
assert.equal(config.app.windows[0].label, 'main');
assert.ok(config.app.security.csp.includes('connect-src ipc: http://ipc.localhost'));
assert.ok(!config.app.security.csp.includes('https:'));
const capabilities = JSON.parse(await read('src-tauri/capabilities/main.json'));
assert.deepEqual(capabilities.windows, ['main']);
assert.ok(!capabilities.permissions.some((permission) => /^(http|shell|fs|opener):/.test(permission)));

const locales = ['en', 'de', 'tr', 'es', 'fr', 'ar', 'uk', 'ru'];
const reference = JSON.parse(await read('src/locales/en.json'));
const keys = Object.keys(reference).sort();
const placeholders = (value) =>
  [...new Set([...value.matchAll(/\{([a-zA-Z_][\w]*)\}/g)].map((match) => match[1]))].sort();
const { PLURAL_FORMS } = await import('../src/domain/language.ts');
for (const locale of locales) {
  const messages = JSON.parse(await read(`src/locales/${locale}.json`));
  assert.deepEqual(Object.keys(messages).sort(), keys, `Message keys differ: ${locale}`);
  for (const key of keys) {
    assert.equal(typeof messages[key], 'string');
    assert.ok(messages[key].trim().length > 0, `${locale}.${key} is empty`);
    assert.deepEqual(
      placeholders(messages[key]),
      placeholders(reference[key]),
      `Placeholders differ: ${locale}.${key}`,
    );
    // A plural message needs one form for every category of its language, and only plural messages contain a |.
    const forms = messages[key].split('|').length;
    assert.equal(forms, reference[key].includes('|') ? PLURAL_FORMS[locale].length : 1, `Forms: ${locale}.${key}`);
  }
}
// macOS shows the microphone request, the application menu, and file dialogs in these languages only.
const bundledLanguages = /<key>CFBundleLocalizations<\/key><array>(.*?)<\/array>/.exec(
  await read('src-tauri/Info.plist'),
)?.[1];
assert.deepEqual(
  [...(bundledLanguages ?? '').matchAll(/<string>(\w+)<\/string>/g)].map((match) => match[1]),
  locales,
);
for (const locale of locales) {
  const file = `${locale}.lproj/InfoPlist.strings`;
  assert.equal(config.bundle.macOS.files[`Resources/${file}`], `macos/${file}`);
  assert.match(await read(`src-tauri/macos/${file}`), /^"NSMicrophoneUsageDescription" = "[^"]+";\n$/);
}

const ignored = new Set(['node_modules', 'target', 'dist', '.git', 'gen', 'test-results', 'playwright-report']);
async function files(directory) {
  const output = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...(await files(path)));
    else output.push(path);
  }
  return output;
}
const sourcePaths = (await files(join(root, 'src'))).filter((path) => /\.(ts|vue)$/.test(path));
const frontend = (await Promise.all(sourcePaths.map((path) => readFile(path, 'utf8')))).join('\n');
assert.ok(!/\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(/.test(frontend), 'The WebView must not make network requests.');
assert.ok(!/\b(?:localStorage|sessionStorage)\b/.test(frontend), 'Browser persistence is not allowed.');
assert.ok(!/v-html\s*=/.test(frontend), 'Generated text must be rendered as text.');
const nativePaths = (await files(join(root, 'src-tauri/src'))).filter((path) => path.endsWith('.rs'));
const native = (await Promise.all(nativePaths.map((path) => readFile(path, 'utf8')))).join('\n');
assert.ok(
  !/\b(?:dotenv|dotenvy|loadEnv)\b|import\.meta\.env|process\.env/.test(frontend),
  'Frontend settings cannot use environment configuration.',
);
assert.ok(
  !/std::env::(?:var|var_os)\s*\(|(?:option_)?env!\(\s*"(?:SIP_|SUPPORT_|VITE_)/.test(native),
  'Native settings cannot use environment configuration.',
);
assert.match(await read('vite.config.ts'), /envDir:\s*false/);
assert.match(await read('vite.config.ts'), /envPrefix:\s*\[\]/);
const handlers = await read('src-tauri/src/lib.rs');
const commands = native;
const declarations = [...native.matchAll(/#\[tauri::command\]\s*pub (?:async )?fn ([a-z_]+)\(/g)].map(
  (match) => match[1],
);
assert.equal(new Set(declarations).size, declarations.length, 'Native command identifiers must be unique.');
for (const name of declarations)
  assert.match(handlers, new RegExp(`::${name}\\b`), `Native command is not registered: ${name}`);
for (const name of ['export_backup', 'restore_backup'])
  assert.ok(declarations.includes(name), `Missing backup command: ${name}`);
// Every literal in the first argument of t(…), also in a condition, and every keypath of an <i18n-t>.
const used = new Set([...frontend.matchAll(/\bkeypath="([^"]+)"/g)].map((match) => match[1]));
for (const { index } of frontend.matchAll(/\bt\(/g)) {
  let end = index + 2;
  for (let depth = 0; end < frontend.length; end++) {
    if ('([{'.includes(frontend[end])) depth++;
    else if (')]}'.includes(frontend[end]) && !depth--) break;
    else if (frontend[end] === ',' && !depth) break;
  }
  const argument = frontend.slice(index + 2, end).replace(/[=!]==?\s*(['"]).*?\1/g, '');
  for (const match of argument.matchAll(/(['"])([a-zA-Z_]\w*)\1/g)) used.add(match[2]);
}
for (const match of native.matchAll(/\b(?:label|text)\(\s*(?:[\w.()?]+,\s*)?"([a-z]\w*)",?\s*\)/g)) used.add(match[1]);
assert.ok(used.size > 300, 'The search for message keys no longer finds them.');
for (const key of used) assert.ok(Object.hasOwn(reference, key), `Untranslated UI label: ${key}`);
for (const key of [
  'in_progress',
  'open',
  'resolved',
  'pending',
  'sending',
  'submitted',
  'delivery_unknown',
  'failed',
  'held',
  'cancelled',
  'information_request',
  'quote_request',
  'booking_request',
  'order_request',
  'complaint',
  'technical_support',
  'callback_request',
  'other',
  'trayOpen',
  'trayRecord',
  'textFiles',
  'speechModelFiles',
  'encryptedBackupFiles',
  // Built from a state: filters, themes, recording phases, SIP phases, and the steps of an intake.
  'filter_all',
  'filter_pinned',
  'filter_archived',
  'system',
  'light',
  'dark',
  'idle',
  'starting',
  'recording',
  'finalizing',
  'sip_checking',
  'sip_checked',
  'sip_failed',
  'sip_cancelled',
  'sip_expired',
  'sip_internal',
  'history_created',
  'history_reviewed',
  'history_handoff_approved',
  'history_restored',
  'history_delivery_retry',
  'history_delivery_cancel',
])
  assert.ok(Object.hasOwn(reference, key), `Missing stable label: ${key}`);
assert.ok(!/HttpServer|axum::Router|actix_web::/.test(native), 'No application API server is allowed.');
assert.equal((await read('.nvmrc')).trim(), (await read('.node-version')).trim(), 'Node pins must match.');
// GitHub Actions is for releases only. Every check, test, and scan runs locally, so a hosted run costs nothing by default.
const runners = ['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-26', 'macos-26-intel', 'windows-2025', 'windows-11-arm'];
const workflowDirectory = join(root, '.github/workflows');
const workflows = existsSync(workflowDirectory)
  ? (await readdir(workflowDirectory)).filter((name) => /\.ya?ml$/.test(name))
  : [];
for (const name of workflows) {
  const source = await read(`.github/workflows/${name}`);
  const workflow = parse(source);
  const on = workflow.on;
  const triggers =
    typeof on === 'string' ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((key) => [key, null])) : on;
  assert.ok(triggers && Object.keys(triggers).length, `${name} has no trigger.`);
  for (const [trigger, filter] of Object.entries(triggers)) {
    if (trigger === 'workflow_dispatch') continue;
    assert.equal(
      trigger,
      'push',
      `${name} runs on ${trigger}. Workflows run only on a version tag or manual dispatch.`,
    );
    assert.deepEqual(Object.keys(filter ?? {}), ['tags'], `${name} must run on push only for tags.`);
    assert.ok(
      [filter.tags].flat().every((tag) => /^v/.test(tag)),
      `${name} must run only on v* version tags.`,
    );
  }
  assert.deepEqual(workflow.permissions, { contents: 'read' }, `${name} needs top-level permissions: contents: read.`);
  assert.equal(workflow.concurrency?.['cancel-in-progress'], false, `${name} needs a group that cancels nothing.`);
  assert.equal(workflow.defaults?.run?.shell, 'bash', `${name} must run its steps with bash and pipefail.`);
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const place = `${name}, job ${id}`;
    const matrix = job.strategy?.matrix?.include ?? [{ runner: job['runs-on'] }];
    for (const { runner } of matrix) assert.ok(runners.includes(runner), `${place} uses the runner ${runner}.`);
    assert.ok(job['timeout-minutes'], `${place} needs timeout-minutes.`);
    const allowed = { sign: ['attestations', 'id-token'], publish: ['contents'] }[id] ?? [];
    const writes = Object.entries(job.permissions ?? {}).filter(([, access]) => access === 'write');
    assert.deepEqual(writes.map(([scope]) => scope).sort(), allowed, `${place} may write only ${allowed.join(', ')}.`);
    for (const step of job.steps) {
      const action = step.uses?.split('@')[0] ?? '';
      if (action === 'actions/checkout') {
        assert.ok(!allowed.length, `${place} must not check out the repository.`);
        assert.equal(step.with?.['persist-credentials'], false, `${place} must not keep the token after checkout.`);
      }
      if (action === 'actions/upload-artifact') {
        assert.equal(step.with['if-no-files-found'], 'error', `${place} must fail without files to upload.`);
        assert.ok(step.with['retention-days'] <= 5, `${place} keeps its files too long.`);
      }
      assert.ok(!/\$\{\{/.test(step.run ?? ''), `${place} must pass values to scripts through env.`);
    }
  }
  for (const [, action] of source.matchAll(/^\s*(?:-\s*)?uses:\s*['"]?([^\s'"#]+)/gm))
    assert.ok(
      action.startsWith('./') || /@[0-9a-f]{40}$/.test(action),
      `${name} must pin ${action} to a full commit SHA.`,
    );
}
// Skills have one copy in .agents/skills, which Codex reads. Claude Code reads .claude/skills, where each is a link.
const skillNames = (await readdir(join(root, '.agents/skills'), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const skillFields = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];
for (const name of skillNames) {
  assert.ok(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64, `Invalid skill name: ${name}`);
  const frontmatter = (await read(`.agents/skills/${name}/SKILL.md`)).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(frontmatter, `${name}/SKILL.md needs YAML frontmatter.`);
  const meta = parse(frontmatter[1]);
  assert.equal(meta.name, name, `${name}/SKILL.md must declare name: ${name}.`);
  assert.ok(
    typeof meta.description === 'string' && meta.description.trim() && meta.description.length <= 1024,
    `${name}/SKILL.md needs a description of 1 to 1024 characters.`,
  );
  for (const field of Object.keys(meta))
    assert.ok(skillFields.includes(field), `${name}/SKILL.md uses ${field}, which only some clients read.`);
  const link = join(root, '.claude/skills', name);
  const target = `../../.agents/skills/${name}`;
  const entry = await lstat(link).catch(() => null);
  // Git without symlink support checks a link out as a file that holds its target.
  const linked = entry?.isSymbolicLink()
    ? (await readlink(link)) === target
    : entry?.isFile() && (await readFile(link, 'utf8')) === target;
  assert.ok(linked, `.claude/skills/${name} must be a relative symlink to ${target}, never a copy.`);
}
for (const entry of await readdir(join(root, '.claude/skills'), { withFileTypes: true }))
  assert.ok(
    entry.isDirectory() || skillNames.includes(entry.name),
    `.claude/skills/${entry.name} points to no skill in .agents/skills.`,
  );
for (const path of sourcePaths) {
  const text = await readFile(path, 'utf8');
  for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const target = join(dirname(path), match[1]);
    const candidates = [target, `${target}.ts`, `${target}.vue`, `${target}.json`];
    assert.ok(
      candidates.some((candidate) => existsSync(candidate)),
      `Missing relative import in ${relative(root, path)}: ${match[1]}`,
    );
  }
}

const invokeNames = [...frontend.matchAll(/\binvoke(?:<[^;]*?>)?\s*\(\s*['"]([a-z_]+)['"]/g)].map((match) => match[1]);
for (const name of new Set(invokeNames))
  assert.match(commands, new RegExp(`pub (?:async )?fn ${name}\\(`), `Missing native command: ${name}`);
const allFiles = await files(root);
const oldNames = [
  ['voice', 'to', 'text'].join('-'),
  ['Voice', '2Text'].join(''),
  ['Voice', 'Text'].join(''),
  ['CC', 'AI'].join(''),
];
for (const path of allFiles) {
  const name = relative(root, path);
  assert.ok(!/\.(wav|mp3|ogg|flac|m4a)$/i.test(name), `Audio files must not be shipped: ${name}`);
  if (/\.(?:ts|vue|rs|toml|json|md|yml|mjs|html|plist)$/.test(path)) {
    // NFKC also catches full-width spellings that a plain text replacement misses.
    const text = (await readFile(path, 'utf8')).normalize('NFKC').toLowerCase();
    for (const oldName of oldNames)
      assert.ok(!text.includes(oldName.toLowerCase()), `Unexpected product identifier in ${name}`);
  }
}
console.log(
  `Support project checks passed: version, desktop configuration, ${locales.length} locales × ${keys.length} messages, ${declarations.length} native command registrations, ${workflows.length} release workflows, ${skillNames.length} shared skills, and source boundaries.`,
);
