import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import config from '../vite.config.ts';

test('Vite ignores dotenv files and process-provided application values in built code', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'support env boundary '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const names = ['VITE_SUPPORT_TEST_CANARY', 'SIP_SUPPORT_TEST_CANARY', 'SUPPORT_TEST_CANARY'];
  const prior = names.map((name) => process.env[name]);
  names.forEach((name) => {
    process.env[name] = 'support-process-private-canary';
  });
  t.after(() =>
    names.forEach((name, i) => {
      if (prior[i] === undefined) delete process.env[name];
      else process.env[name] = prior[i];
    }),
  );
  await writeFile(join(root, '.env'), names.map((name) => `${name}=support-file-private-canary`).join('\n'));
  await writeFile(join(root, 'index.html'), '<script type="module" src="/main.js"></script>');
  await writeFile(
    join(root, 'main.js'),
    'globalThis.canaries = [import.meta.env.VITE_SUPPORT_TEST_CANARY, import.meta.env.SIP_SUPPORT_TEST_CANARY, import.meta.env.SUPPORT_TEST_CANARY];',
  );
  const result = await build({
    ...config,
    root,
    configFile: false,
    logLevel: 'silent',
    build: { ...config.build, write: false },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((bundle) => bundle.output ?? []);
  assert.ok(outputs.some((o) => o.type === 'chunk'));
  const code = outputs
    .filter((o) => o.type === 'chunk')
    .map((o) => o.code)
    .join('\n');
  assert.ok(!code.includes('support-process-private-canary'));
  assert.ok(!code.includes('support-file-private-canary'));
  assert.match(code, /canaries/);
});
