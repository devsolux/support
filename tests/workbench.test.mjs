import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addresses,
  activityByDay,
  duration,
  filterNotes,
  intakeSource,
  INTENTS,
  noteTitle,
  routingPreview,
  ticketStatus,
  wordCount,
  EMPTY_WORKBENCH,
} from '../src/domain/workbench.ts';

const note = (id, overrides = {}) => ({
  id,
  title: '',
  text: '',
  ai_text: '',
  ai_source: null,
  created_at: 0,
  updated_at: 0,
  revision: 0,
  warning: null,
  pinned: false,
  archived: false,
  ...overrides,
});
const department = (id, overrides = {}) => ({
  id,
  name: id,
  enabled: true,
  priority: 10,
  categories: [],
  to: [`${id}@example.com`],
  cc: [],
  fallback: false,
  ...overrides,
});
const settings = (departments) => ({ ...structuredClone(EMPTY_WORKBENCH.integrations), departments });
const request = (category) => ({ category, statement: 'Original source quotation.', summary: 'Reviewed summary.' });

test('note title prefers an explicit title without changing source data', () => {
  const value = note('one', { title: '  Project ideas  ', text: 'Some source text.' });
  assert.equal(noteTitle(value, 'Untitled'), 'Project ideas');
  assert.equal(value.title, '  Project ideas  ');
});
test('untitled notes use the first nonempty source line', () => {
  assert.equal(noteTitle(note('one', { text: '\nMeeting summary\nNext line' }), 'Untitled'), 'Meeting summary');
  assert.equal(noteTitle(note('two'), 'Untitled'), 'Untitled');
});
test('a generated title never splits a character', () => {
  assert.equal(noteTitle({ title: '', text: `${'a'.repeat(69)}😀 tail` }, 'Untitled'), `${'a'.repeat(69)}😀`);
});
test('word counting supports Latin text and empty input', () => {
  assert.equal(wordCount('A clear idea becomes a note.'), 6);
  assert.equal(wordCount('   '), 0);
});
test('word counting supports Turkish and Japanese text', () => {
  assert.equal(wordCount('Merhaba dünya', 'tr'), 2);
  assert.ok(wordCount('今日は晴れです。', 'ja') >= 2);
});
test('word counting has a no-Segmenter fallback', () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true });
  try {
    assert.equal(wordCount('  one   two\nthree  '), 3);
    assert.equal(wordCount(''), 0);
  } finally {
    Object.defineProperty(Intl, 'Segmenter', descriptor);
  }
});
test('notes exclude archives from the active library', () => {
  const values = [note('active'), note('archived', { archived: true })];
  assert.deepEqual(
    filterNotes(values, '', 'all').map((item) => item.id),
    ['active'],
  );
  assert.deepEqual(
    filterNotes(values, '', 'archived').map((item) => item.id),
    ['archived'],
  );
});
test('pinned filter excludes archived pins and does not mutate the input', () => {
  const values = [note('other'), note('pin', { pinned: true }), note('old', { pinned: true, archived: true })];
  assert.deepEqual(
    filterNotes(values, '', 'pinned').map((item) => item.id),
    ['pin'],
  );
  assert.deepEqual(
    values.map((item) => item.id),
    ['other', 'pin', 'old'],
  );
});
test('pins sort first, then recency, then stable identity', () => {
  const values = [
    note('b', { updated_at: 8 }),
    note('a', { updated_at: 8 }),
    note('new', { updated_at: 9 }),
    note('p', { pinned: true }),
  ];
  assert.deepEqual(
    filterNotes(values, '', 'all').map((item) => item.id),
    ['p', 'new', 'a', 'b'],
  );
});
test('search matches body text and normalized Unicode', () => {
  const values = [note('one', { title: 'ＳＵＰＰＯＲＴ', text: 'A helpful transcript.' }), note('two')];
  assert.deepEqual(
    filterNotes(values, 'support', 'all').map((item) => item.id),
    ['one'],
  );
  assert.deepEqual(
    filterNotes(values, 'HELPFUL', 'all').map((item) => item.id),
    ['one'],
  );
});
test('Turkish search respects dotted and dotless I', () => {
  const values = [note('one', { title: 'İSTANBUL' }), note('two', { title: 'IŞIK' })];
  assert.deepEqual(
    filterNotes(values, 'istanbul', 'all', 'tr').map((item) => item.id),
    ['one'],
  );
  assert.deepEqual(
    filterNotes(values, 'ışık', 'all', 'tr').map((item) => item.id),
    ['two'],
  );
});
test('source snapshots are refreshed and independent of the note object', () => {
  const values = [note('one', { text: 'Original', revision: 2 })];
  const first = intakeSource(values, 'one');
  values[0].text = 'Corrected';
  values[0].revision = 3;
  const second = intakeSource(values, 'one');
  assert.equal(first.text, 'Original');
  assert.equal(first.revision, 2);
  assert.equal(second.text, 'Corrected');
  assert.equal(second.revision, 3);
  assert.equal(intakeSource(values, 'missing'), null);
});
test('the delivery preview keeps request scopes separate', () => {
  const value = settings([
    department('support', { categories: ['technical_support'] }),
    department('sales', { categories: ['quote_request'] }),
  ]);
  const preview = routingPreview(value, [request('technical_support'), request('quote_request')]);
  assert.equal(preview.length, 2);
  assert.equal(preview[0].requests[0].category, 'technical_support');
  assert.deepEqual(preview[0].to, ['support@example.com']);
  assert.equal(preview[1].requests[0].category, 'quote_request');
  assert.deepEqual(preview[1].to, ['sales@example.com']);
});
test('multiple requests for the same department share an audience preview', () => {
  const preview = routingPreview(settings([department('help', { categories: ['complaint', 'technical_support'] })]), [
    request('complaint'),
    request('technical_support'),
  ]);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].requests.length, 2);
});
test('lower numeric priority wins and disabled rules cannot receive text', () => {
  const preview = routingPreview(
    settings([
      department('disabled', { enabled: false, priority: 0, categories: ['other'] }),
      department('later', { priority: 10, categories: ['other'] }),
      department('first', { priority: 1, categories: ['other'] }),
    ]),
    [request('other')],
  );
  assert.equal(preview[0].departmentId, 'first');
});
test('unmatched requests use only the configured fallback', () => {
  const preview = routingPreview(settings([department('review', { fallback: true })]), [request('other')]);
  assert.equal(preview[0].departmentId, 'review');
  assert.throws(
    () => routingPreview(settings([]), [request('other')]),
    (error) => error.code === 'route_missing',
  );
});
test('fallback rules can also have ordinary category matches', () => {
  const preview = routingPreview(
    settings([
      department('review', { fallback: true, priority: 1, categories: ['other'] }),
      department('later', { priority: 10, categories: ['other'] }),
    ]),
    [request('other')],
  );
  assert.equal(preview[0].departmentId, 'review');
});
test('conflicting priority and multiple fallback rules fail closed', () => {
  assert.throws(
    () =>
      routingPreview(
        settings([department('a', { categories: ['other'] }), department('b', { categories: ['other'] })]),
        [request('other')],
      ),
    (error) => error.code === 'routing_conflict',
  );
  assert.throws(
    () =>
      routingPreview(settings([department('a', { fallback: true }), department('b', { fallback: true })]), [
        request('other'),
      ]),
    (error) => error.code === 'routing_conflict',
  );
});
test('approved preview arrays and summaries cannot follow later configuration edits', () => {
  const value = settings([department('help', { categories: ['other'], cc: ['owner@example.com'] })]);
  const source = [request('other')];
  const preview = routingPreview(value, source);
  value.departments[0].to[0] = 'changed@example.com';
  value.departments[0].cc = [];
  source[0].summary = 'Changed';
  assert.deepEqual(preview[0].to, ['help@example.com']);
  assert.deepEqual(preview[0].cc, ['owner@example.com']);
  assert.equal(preview[0].requests[0].summary, 'Reviewed summary.');
});
test('intents retain their eight stable English identifiers', () => {
  assert.equal(INTENTS.length, 8);
  assert.equal(new Set(INTENTS).size, 8);
  assert.ok(INTENTS.includes('booking_request'));
});
test('resolved requires review, queued work, and known success', () => {
  assert.equal(ticketStatus(true, [], true, ['submitted']), 'resolved');
  assert.equal(ticketStatus(true, [], false, ['submitted']), 'in_progress');
  assert.equal(ticketStatus(true, [], true, []), 'in_progress');
});
test('blocking review takes precedence over successful handoff', () => {
  assert.equal(ticketStatus(false, [], true, ['submitted']), 'open');
  assert.equal(ticketStatus(true, ['audio_gap'], true, ['submitted']), 'open');
});
test('all combinations of three handoff states preserve status invariants', () => {
  const states = ['pending', 'sending', 'submitted', 'delivery_unknown', 'failed', 'held', 'cancelled'];
  for (const a of states)
    for (const b of states)
      for (const c of states) {
        const outcomes = [a, b, c];
        const result = ticketStatus(true, [], true, outcomes);
        assert.ok(['open', 'in_progress', 'resolved'].includes(result));
        if (result === 'resolved') assert.ok(outcomes.every((state) => state === 'submitted'));
        if (outcomes.some((state) => ['held', 'failed', 'cancelled', 'delivery_unknown'].includes(state)))
          assert.equal(result, 'open');
        assert.equal(ticketStatus(true, ['gap'], true, outcomes), 'open');
        assert.equal(ticketStatus(false, [], true, outcomes), 'open');
      }
});
test('recipient parsing preserves mailbox case and deduplicates exact values', () => {
  assert.deepEqual(addresses('Person@example.com, second@example.com;Person@example.com\nthird@example.com'), [
    'Person@example.com',
    'second@example.com',
    'third@example.com',
  ]);
  assert.deepEqual(addresses('Person@example.com, person@example.com'), ['Person@example.com', 'person@example.com']);
  assert.deepEqual(addresses(' ,;\n'), []);
});
test('elapsed time is derived from milliseconds with a nonnegative floor', () => {
  assert.equal(duration(0), '00:00');
  assert.equal(duration(-300), '00:00');
  assert.equal(duration(61_999), '01:01');
  assert.equal(duration(600_000), '10:00');
});
test('activity displays seven unique calendar days and real note counts', () => {
  const now = new Date(2026, 8, 10, 12).getTime();
  const values = [
    note('a', { created_at: now }),
    note('b', { created_at: now - 86400000 }),
    note('c', { created_at: now - 86400000 * 8 }),
  ];
  const result = activityByDay(values, now, 'de');
  assert.equal(result.length, 7);
  assert.equal(new Set(result.map((item) => item.key)).size, 7);
  assert.equal(result[6].count, 1);
  assert.equal(result[5].count, 1);
  assert.equal(
    result.reduce((sum, item) => sum + item.count, 0),
    2,
  );
});
