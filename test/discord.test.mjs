import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  allowedMentionsFor,
  assertWebhookUrl,
  batchEmbeds,
  clip,
  CONTENT_STYLE,
  embedCharCount,
  LIMITS,
  mentionContent,
  postEmbeds,
  resetPacing,
  sanitizeEmbed,
} from '../src/discord.mjs';

beforeEach(resetPacing);

const WEBHOOK = 'https://discord.com/api/webhooks/123456789/abcDEF-token_1';

const okResponse = (headers = {}) => ({
  ok: true,
  status: 200,
  headers: new Headers(headers),
  json: async () => ({ id: '1' }),
  text: async () => '{}',
});

function recorder(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return queue.length > 1 ? queue.shift() : queue[0];
    },
  };
}

test('clip respects the budget and returns undefined for empties', () => {
  assert.equal(clip('hello', 10), 'hello');
  assert.equal(clip('hello world', 8), 'hello w…');
  assert.equal(clip('hello world', 8).length, 8, 'the ellipsis is inside the budget');
  assert.equal(clip('hello world  x', 13), 'hello world…', 'no dangling whitespace before the ellipsis');
  assert.equal(clip('   ', 10), undefined);
  assert.equal(clip(undefined, 10), undefined);
});

test('clip does not split a Unicode surrogate pair', () => {
  assert.equal(clip('a😀b', 3), 'a…');
});

test('sanitizeEmbed clamps every documented limit and drops empty members', () => {
  const embed = sanitizeEmbed({
    title: 'T'.repeat(400),
    description: 'D'.repeat(5000),
    author: { name: 'A'.repeat(400) },
    footer: { text: 'F'.repeat(3000) },
    fields: Array.from({ length: 30 }, () => ({ name: 'n'.repeat(300), value: 'v'.repeat(2000) })),
    color: 'nope',
    image: undefined,
  });
  assert.equal(embed.title.length, LIMITS.TITLE);
  assert.equal(embed.description.length, LIMITS.DESCRIPTION);
  assert.equal(embed.author.name.length, LIMITS.AUTHOR_NAME);
  assert.equal(embed.footer.text.length, LIMITS.FOOTER);
  assert.equal(embed.fields.length, LIMITS.FIELDS);
  assert.equal(embed.fields[0].name.length, LIMITS.FIELD_NAME);
  assert.equal(embed.fields[0].value.length, LIMITS.FIELD_VALUE);
  assert.equal('color' in embed, false, 'non-integer colour dropped rather than sent as NaN');
  assert.equal('image' in embed, false);
});

test('batchEmbeds caps at 10 per message', () => {
  const batches = batchEmbeds(Array.from({ length: 23 }, (_, i) => ({ title: `t${i}` })));
  assert.deepEqual(batches.map((b) => b.length), [10, 10, 3]);
});

test('batchEmbeds also respects the 6000-character total', () => {
  const big = { title: 'x'.repeat(200), description: 'y'.repeat(2000) }; // 2200 chars each
  const batches = batchEmbeds([big, big, big, big]);
  assert.deepEqual(batches.map((b) => b.length), [2, 2]);
  for (const batch of batches) {
    assert.ok(batch.reduce((n, e) => n + embedCharCount(e), 0) <= LIMITS.TOTAL_CHARS);
  }
});

test('a single oversized embed still ships as its own message', () => {
  const batches = batchEmbeds([{ description: 'z'.repeat(LIMITS.TOTAL_CHARS + 500) }]);
  assert.equal(batches.length, 1);
});

test('only real Discord webhook URLs are accepted', () => {
  assert.doesNotThrow(() => assertWebhookUrl(WEBHOOK));
  assert.doesNotThrow(() => assertWebhookUrl('https://discord.com/api/v10/webhooks/1/tok'));
  assert.throws(() => assertWebhookUrl('https://evil.example.com/api/webhooks/1/tok'), /not a Discord host/);
  assert.throws(() => assertWebhookUrl('http://discord.com/api/webhooks/1/tok'), /must be https/);
  assert.throws(() => assertWebhookUrl('https://discord.com/api/webhooks/notanid/tok'), /does not look like/);
  assert.throws(() => assertWebhookUrl('nonsense'), /not a valid URL/);
});

test('posts with wait=true and suppresses mentions', async () => {
  const { calls, fetchImpl } = recorder([okResponse()]);
  const result = await postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl, username: 'Feeds' });
  assert.deepEqual(result, { messages: 1, embeds: 1 });
  assert.match(calls[0].url, /\?wait=true$/);
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
  assert.equal(calls[0].body.username, 'Feeds');
});

test('@everyone in feed content cannot ping the channel', async () => {
  const { calls, fetchImpl } = recorder([okResponse()]);
  await postEmbeds(WEBHOOK, [{ title: '@everyone free money', description: '<@&role>' }], { fetchImpl });
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
});

test('honours retry_after on 429 then succeeds', async () => {
  const slept = [];
  const rateLimited = {
    ok: false,
    status: 429,
    headers: new Headers({ 'retry-after': '9' }),
    json: async () => ({ retry_after: 0.75, global: false }),
    text: async () => '{}',
  };
  const { calls, fetchImpl } = recorder([rateLimited, okResponse()]);
  let clock = 0;
  const sleep = async (ms) => { slept.push(ms); clock += ms; };
  const result = await postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl, sleep, now: () => clock });
  assert.equal(result.messages, 1);
  assert.equal(calls.length, 2);
  // 1000 = body retry_after (0.75s) + 250ms margin, and the header's 9s loses.
  // 300 = the retried POST is another request to this webhook, so it is paced too; the
  // 1000ms backoff already counts toward minGapMs (1300), leaving 300.
  assert.deepEqual(slept, [1000, 300]);
});

test('gives up on 429 after maxRetries', async () => {
  const rateLimited = { ok: false, status: 429, headers: new Headers(), json: async () => ({ retry_after: 0 }), text: async () => '{}' };
  const { fetchImpl } = recorder([rateLimited]);
  await assert.rejects(
    () => postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl, sleep: async () => {}, maxRetries: 2 }),
    /Discord responded 429/
  );
});

test('retries 5xx with backoff but throws 4xx immediately', async () => {
  const slept = [];
  const serverError = { ok: false, status: 503, headers: new Headers(), text: async () => 'nope', json: async () => ({}) };
  const { calls, fetchImpl } = recorder([serverError, okResponse()]);
  let clock = 0;
  const sleep = async (ms) => { slept.push(ms); clock += ms; };
  await postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl, sleep, now: () => clock });
  assert.equal(calls.length, 2);
  // 1000ms 5xx backoff, then the 300ms remainder of the per-webhook gap.
  assert.deepEqual(slept, [1000, 300]);

  const badRequest = { ok: false, status: 400, headers: new Headers(), text: async () => '{"embeds":["bad"]}', json: async () => ({}) };
  const second = recorder([badRequest]);
  await assert.rejects(() => postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl: second.fetchImpl }), /Discord responded 400/);
  assert.equal(second.calls.length, 1, 'no retry on a client error');
});

test('waits when the rate-limit bucket is exhausted', async () => {
  const slept = [];
  const { fetchImpl } = recorder([okResponse({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '1.5' })]);
  await postEmbeds(WEBHOOK, [{ title: 'a' }], { fetchImpl, sleep: async (ms) => slept.push(ms) });
  assert.deepEqual(slept, [1600]);
});

test('inserts a gap between messages to stay under the per-channel cap', async () => {
  const slept = [];
  const { calls, fetchImpl } = recorder([okResponse()]);
  // The stubbed sleep must drive the clock the pacer reads, or the gap it charges is
  // 1300 minus however long the real wall clock happened to advance — 1300 on a fast
  // machine, 1299 on a slower CI runner.
  let clock = 0;
  const sleep = async (ms) => { slept.push(ms); clock += ms; };
  await postEmbeds(WEBHOOK, Array.from({ length: 21 }, (_, i) => ({ title: `t${i}` })), {
    fetchImpl,
    sleep,
    now: () => clock,
    minGapMs: 1300,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(slept, [1300, 1300]);
});

test('dry run posts nothing', async () => {
  const { calls, fetchImpl } = recorder([okResponse()]);
  const result = await postEmbeds(WEBHOOK, [{ title: 'a' }, { title: 'b' }], { fetchImpl, dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(result.messages, 1);
});

test('mentionContent builds role and user mentions, with optional lead text', () => {
  assert.equal(mentionContent({ roles: ['123456789012345678'] }), '<@&123456789012345678>');
  assert.equal(mentionContent({ users: ['123456789012345678'] }), '<@123456789012345678>');
  assert.equal(
    mentionContent({ roles: ['111111111111111111'], users: ['222222222222222222'], text: 'New hardware:' }),
    '<@&111111111111111111> <@222222222222222222> New hardware:'
  );
  assert.equal(mentionContent({}), undefined, 'nothing to ping means no content field at all');
  assert.ok(mentionContent({ roles: ['1'.repeat(18)], text: 'x'.repeat(1976) }).length <= LIMITS.CONTENT);
});

test('single-item content stays plain and batch titles use regular-weight bullets', () => {
  assert.equal(
    mentionContent({}, 'New iPhone: 26.1!\nA better camera.', false, false, CONTENT_STYLE.PLAIN),
    'New iPhone: 26.1!\n\nA better camera.'
  );
  assert.equal(
    mentionContent({}, 'iOS 26.1: New features!\nmacOS 16.1: New tools.', false, false, CONTENT_STYLE.BULLETED),
    '• iOS 26.1: New features!\n• macOS 16.1: New tools.'
  );
});

test('release grouping happens before batch bullet formatting', () => {
  assert.equal(
    mentionContent({}, '26.6.2 - iOS, iPadOS\n26.6.1 - macOS, watchOS', false, true, CONTENT_STYLE.BULLETED),
    '• 26.6.2: iOS, iPadOS\n• 26.6.1: macOS, watchOS'
  );
});

test('summarized batch titles remain one bullet each despite sentence punctuation or ellipses', () => {
  assert.equal(
    mentionContent(
      {},
      'Wild finishes reshape the NFL playoff race; inside the latest coaching carousel drama. Plus more.\nCover 32: Time to buy Shedeur Sanders? Week 14 game balls… and biggest gaffes.',
      true,
      false,
      CONTENT_STYLE.BULLETED
    ),
    '• Wild finishes reshape the NFL playoff race; inside the latest coaching carousel drama. Plus more.\n• Cover 32: Time to buy Shedeur Sanders? Week 14 game balls… and biggest gaffes.'
  );
});

test('notification content can exceed 400 characters but stays within Discord limits', () => {
  const body = 'This update adds useful details. '.repeat(30);
  const single = mentionContent({}, `Major update\n${body}`, false, false, CONTENT_STYLE.PLAIN);
  assert.ok(single.length > 400);
  assert.ok(single.length <= LIMITS.CONTENT);

  const batch = mentionContent({}, 'Headline '.repeat(300), false, false, CONTENT_STYLE.BULLETED);
  assert.ok(batch.length <= LIMITS.CONTENT);
  assert.equal(Buffer.from(batch, 'utf8').toString('utf8'), batch, 'truncation must preserve valid Unicode');
});

test('long notification content prefers a complete sentence boundary', () => {
  const firstSentence = `${'Performance and stability improvements '.repeat(30)}are included.`;
  const laterSentence = `Additional details ${'support the update '.repeat(80)}`;
  const content = mentionContent({}, `Major update\n${firstSentence} ${laterSentence}`);

  assert.equal(content, `Major update\n\n${firstSentence}`);
  assert.ok(content.length <= LIMITS.CONTENT);
});

test('OS release summaries are grouped by version and platform', () => {
  const summary = '26.6.2 - iOS, iPadOS\n26.6.1 - macOS, watchOS\n26.6.0 - tvOS';
  assert.equal(mentionContent({}, summary, false, true), '26.6.2: iOS, iPadOS\n26.6.1: macOS, watchOS\n26.6.0: tvOS');
});

test('single-item content keeps the title on its own line and summarizes only the body', () => {
  const summary = 'Apple unveils a new MacBook\nThe new laptop features a faster chip, longer battery life, and a redesigned keyboard.';
  const result = mentionContent({ roles: ['123456789012345678'] }, summary, true);

  assert.ok(result.startsWith('<@&123456789012345678> Apple unveils a new MacBook'), 'the title should remain on its own line directly under the ping');
  assert.ok(!result.includes('Apple unveils a new MacBook\nApple unveils a new MacBook'), 'the title should not be duplicated in the summarized body');
  assert.ok(result.includes('faster chip') || result.includes('battery life') || result.includes('redesigned keyboard'), 'the body should still include body content after summarization');
});

test('short multi-item Apple Dev title batches keep more than one sentence', () => {
  const summary = [
    'Updated Apple Developer Program License Agreement now available.',
    'Updates to age ratings for the Republic of Korea.',
    'Changes for apps in the European Union.',
    'Update: New domain for Sign in with Apple.',
  ].join(' ');
  const result = mentionContent({ roles: ['123456789012345678'] }, summary, true);
  const sentenceCount = (result.match(/[^.!?]+[.!?]+(\s|$)/g) || []).length;
  assert.ok(sentenceCount >= 3, 'short title lists should keep most of their headlines instead of collapsing to a single sentence');
});

test('larger headline batches keep their size instead of being squeezed to 20%', () => {
  const summary = Array.from({ length: 5 }, (_, i) => `Apple headline ${i + 1} about Macs, iPhones, and AI.`).join(' ');
  const result = mentionContent({ roles: ['123456789012345678'] }, summary, true);
  const sentenceCount = (result.match(/[^.!?]+[.!?]+(\s|$)/g) || []).length;
  assert.ok(sentenceCount >= 4, 'larger batches should respect their headline count rather than dropping to a 20% subset');
});

test('summarization does not favor a long sentence padded with stop words', () => {
  const paddedSentence = `The processor and memory improve while ${'the and of to for '.repeat(20)}battery life lasts longer.`;
  const summary = [
    'Chip speed doubles.',
    'Battery life improves.',
    'Keyboard feels quieter.',
    'Display looks brighter.',
    paddedSentence,
  ].join(' ');

  const result = mentionContent({}, summary, true);
  assert.ok(!result.includes(paddedSentence));
  assert.ok(result.includes('Display looks brighter.'));
});

test('beta and RC release summaries keep their prerelease label', () => {
  const summary = 'iOS 26.2 beta 3 (23C5044f). macOS 26.2 beta 2 (25C5033e). watchOS 26.2 RC (23S5040c)';
  assert.equal(
    mentionContent({}, summary, false, true),
    '26.2 beta 3: iOS\n26.2 beta 2: macOS\n26.2 RC: watchOS'
  );
});

test('summary splitting keeps ordinal abbreviations like "No." intact', () => {
  const summary = [
    'The Dolphins land Arch Manning at No. 1, Ohio State star Jeremiah Smith heads to the Cardinals and the Jets hold three first-round picks in a loaded 2027 draft projection.',
    'A second headline follows with a completely different angle.'
  ].join(' ');
  const result = mentionContent({}, summary, true);
  assert.ok(result.includes('No. 1'), 'the ordinal abbreviation should remain attached to the number');
  assert.ok(result.includes('The Dolphins land Arch Manning at No. 1'), 'the summary should retain the full ordinal phrase');
});

test('Apple-style mixed platform/version summaries are grouped by version', () => {
  const summary = 'iOS 18.7.9 (22H355). iPadOS 17.7.11 (21H461). iOS 16.7.16 (20H392). iPadOS 16.7.16 (20H392). iOS 15.8.8 (19H422). iPadOS 15.8.8 (19H422). tvOS 26.6 (23L773). watchOS 26.6 (23U67). iOS 26.6.1 (23G83). iPadOS 26.6.1 (23G83)';
  assert.equal(
    mentionContent({}, summary, false, true),
    '18.7.9: iOS\n17.7.11: iPadOS\n16.7.16: iOS, iPadOS\n15.8.8: iOS, iPadOS\n26.6: tvOS, watchOS\n26.6.1: iOS, iPadOS'
  );
});

test('allowedMentionsFor default-denies and allowlists only the given ids', () => {
  assert.deepEqual(allowedMentionsFor({}), { parse: [] });
  assert.deepEqual(allowedMentionsFor({ roles: ['9'.repeat(18)] }), { parse: [], roles: ['9'.repeat(18)] });
  assert.deepEqual(allowedMentionsFor({ roles: ['1'.repeat(18)], users: ['2'.repeat(18)] }), {
    parse: [],
    roles: ['1'.repeat(18)],
    users: ['2'.repeat(18)],
  });
});

test('a ping goes in content, never in the embed, and is allowlisted', async () => {
  const { calls, fetchImpl } = recorder([okResponse()]);
  const mention = { roles: ['123456789012345678'], text: 'New hardware:' };
  await postEmbeds(WEBHOOK, [{ title: 'iPhone 18' }], {
    fetchImpl,
    content: mentionContent(mention),
    allowedMentions: allowedMentionsFor(mention),
  });
  const body = calls[0].body;
  assert.equal(body.content, '<@&123456789012345678> New hardware:');
  assert.deepEqual(body.allowed_mentions, { parse: [], roles: ['123456789012345678'] });
  assert.equal(JSON.stringify(body.embeds).includes('<@&'), false, 'embeds carry no mention markup');
});

test('a split batch pings only once', async () => {
  const big = { title: 'x'.repeat(200), description: 'y'.repeat(2000) };
  const { calls, fetchImpl } = recorder([okResponse()]);
  await postEmbeds(WEBHOOK, [big, big, big, big], { fetchImpl, sleep: async () => {}, content: '<@&1>' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.content, '<@&1>');
  assert.equal('content' in calls[1].body, false, 'the continuation message must not re-ping');
});

test('mentions are still suppressed by default when no allowlist is given', async () => {
  const { calls, fetchImpl } = recorder([okResponse()]);
  await postEmbeds(WEBHOOK, [{ title: '@everyone' }], { fetchImpl });
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
});

test('an empty embed list is a no-op and never validates the URL', async () => {
  assert.deepEqual(await postEmbeds('garbage', [], {}), { messages: 0, embeds: 0 });
});
