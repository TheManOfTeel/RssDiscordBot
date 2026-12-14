/**
 * Discord webhook delivery.
 *
 * Documented limits enforced here (Discord developer docs, "Embed Limits"):
 *   10 embeds per message; title 256; description 4096; field name 256; field value 1024;
 *   footer 2048; author name 256; 25 fields; and 6000 characters TOTAL across every embed
 *   in one message. Exceeding any of them is a 400, not a truncation.
 *
 * Webhooks are additionally throttled to roughly 30 messages/minute per channel, which is
 * separate from the per-route bucket reported in the X-RateLimit-* headers. `minGapMs`
 * below is the budget for that; the headers handle the rest.
 */

export const LIMITS = {
  EMBEDS_PER_MESSAGE: 10,
  TOTAL_CHARS: 6000,
  TITLE: 256,
  DESCRIPTION: 4096,
  FOOTER: 2048,
  AUTHOR_NAME: 256,
  FIELDS: 25,
  FIELD_NAME: 256,
  FIELD_VALUE: 1024,
  CONTENT: 2000,
};

export const CONTENT_STYLE = Object.freeze({
  PLAIN: 'plain',
  BULLETED: 'bulleted',
});

export class DiscordError extends Error {
  /** @param {number} status @param {*} body - Discord response body */
  constructor(status, body) {
    super(`Discord responded ${status}: ${typeof body === 'string' ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

export class EmbedSizeOverflowError extends Error {
  /** @param {object} embed @param {number} cost @param {number} max */
  constructor(embed, cost, max) {
    super(`Embed size ${cost} exceeds limit ${max}: ${JSON.stringify(embed).slice(0, 500)}`);
    this.embed = embed;
    this.cost = cost;
    this.max = max;
  }
}

/** @param {number} ms @returns {Promise<void>} */
const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lastPostAt = new Map();   // webhook id -> ms timestamp of last POST
const chains = new Map();       // webhook id -> serialization chain
/** @param {string} url @returns {string} */
const webhookKey = (url) => new URL(url).pathname.split('/')[3] ?? url;

/** Clear shared webhook pacing state between tests. */
export function resetPacing() {
  lastPostAt.clear();
  chains.clear();
}

/**
 * Serialize and space POSTs for one webhook.
 * @param {string} key
 * @param {number} minGapMs
 * @param {(ms: number) => Promise<void>} sleep
 * @param {() => Promise<*>} fn
 * @param {() => number} now
 * @returns {Promise<*>}
 */
async function paced(key, minGapMs, sleep, fn, now) {
  const run = (chains.get(key) ?? Promise.resolve()).then(async () => {
    // -Infinity, not 0: a webhook we have never posted to must not be made to wait.
    const since = now() - (lastPostAt.get(key) ?? -Infinity);
    if (since < minGapMs) await sleep(minGapMs - since);
    try { return await fn(); } finally { lastPostAt.set(key, now()); }
  });
  chains.set(key, run.catch(() => {}));
  return run;
}

/**
 * Truncate to `max` UTF-16 code units without splitting Unicode characters.
 * @param {*} value
 * @param {number} max
 * @returns {string|undefined}
 */
export function clip(value, max) {
  if (value == null) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  if (max <= 0) return '';
  if (s.length <= max) return s;
  let prefix = '';
  let length = 0;
  for (const char of s) {
    if (length + char.length > Math.max(0, max - 1)) break;
    prefix += char;
    length += char.length;
  }
  return `${prefix.trimEnd()}…`;
}

/**
 * Remove nullish, empty-string, and empty-array properties.
 * @param {object} object
 * @returns {object}
 */
export function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value == null) continue;
    if (typeof value === 'string' && value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Count characters Discord includes in the combined embed budget.
 * @param {object} embed
 * @returns {number}
 */
export function embedCharCount(embed) {
  let total = 0;
  total += (embed.title ?? '').length;
  total += (embed.description ?? '').length;
  total += (embed.footer?.text ?? '').length;
  total += (embed.author?.name ?? '').length;
  for (const field of embed.fields ?? []) total += (field.name ?? '').length + (field.value ?? '').length;
  return total;
}

/**
 * Clamp embed fields to Discord's documented limits.
 * @param {object} embed
 * @returns {object}
 */
export function sanitizeEmbed(embed) {
  const out = compact({
    title: clip(embed.title, LIMITS.TITLE),
    url: embed.url,
    description: clip(embed.description, LIMITS.DESCRIPTION),
    timestamp: embed.timestamp,
    color: Number.isInteger(embed.color) ? embed.color : undefined,
    author: embed.author?.name ? compact({ name: clip(embed.author.name, LIMITS.AUTHOR_NAME), url: embed.author.url }) : undefined,
    footer: embed.footer?.text ? compact({ text: clip(embed.footer.text, LIMITS.FOOTER) }) : undefined,
    image: embed.image?.url ? { url: embed.image.url } : undefined,
    fields: (embed.fields ?? []).slice(0, LIMITS.FIELDS).map((f) => ({
      name: clip(f.name, LIMITS.FIELD_NAME) ?? '​',
      value: clip(f.value, LIMITS.FIELD_VALUE) ?? '​',
      inline: f.inline === true,
    })),
  });
  return out;
}

/**
 * Truncate an embed to fit the 6000-character budget.
 * Tries to trim the description first, then drops fields if needed.
 * @param {object} embed
 * @param {number} maxChars
 * @returns {object}
 */
function truncateEmbed(embed, maxChars) {
  const currentCost = embedCharCount(embed);
  if (currentCost <= maxChars) return embed;
  const overflow = currentCost - maxChars;
  const cloned = { ...embed };
  if (cloned.description && cloned.description.length > overflow + 3) {
    // Trim description with ellipsis (...)
    cloned.description = cloned.description.slice(0, -(overflow + 3)) + '...';
  } else {
    // If description trim is insufficient, drop fields
    cloned.fields = cloned.fields?.slice(0, Math.max(0, (cloned.fields?.length || 0) - 1));
  }
  return cloned;
}

/**
 * Split embeds into batches within Discord's per-message limits.
 * @param {object[]} embeds
 * @param {{perMessage?: number, totalChars?: number, truncateOnOverflow?: boolean}} [options]
 * @returns {object[][]}
 */
export function batchEmbeds(embeds, { perMessage = LIMITS.EMBEDS_PER_MESSAGE, totalChars = LIMITS.TOTAL_CHARS, truncateOnOverflow = true } = {}) {
  const sanitizedEmbeds = embeds.map(embed => {
    const cost = embedCharCount(embed);
    if (cost > totalChars) {
      if (truncateOnOverflow) {
        return truncateEmbed(embed, totalChars);
      }
      throw new EmbedSizeOverflowError(embed, cost, totalChars);
    }
    return embed;
  });
  const batches = [];
  let batch = [];
  let chars = 0;
  for (const embed of sanitizedEmbeds) {
    const cost = embedCharCount(embed);
    if (batch.length > 0 && (batch.length >= perMessage || chars + cost > totalChars)) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(embed);
    chars += cost;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

const WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);

/**
 * Reject anything that is not a Discord webhook URL. This is a secret-exfiltration guard:
 * a typo'd or tampered config must not POST feed contents to an arbitrary host.
 * @param {string} raw
 * @returns {string} Validated URL
 */
export function assertWebhookUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error('webhook URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('webhook URL must be https');
  if (!WEBHOOK_HOSTS.has(url.hostname)) throw new Error(`webhook host ${url.hostname} is not a Discord host`);
  if (!/^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+$/.test(url.pathname)) {
    throw new Error('webhook URL path does not look like /api/webhooks/<id>/<token>');
  }
  return url.toString();
}

/**
 * Parse Discord's retry delay in milliseconds.
 * @param {Headers} headers
 * @param {object|undefined} body
 * @returns {number}
 */
const retryAfterMs = (headers, body) => {
  const fromBody = Number(body?.retry_after);
  if (Number.isFinite(fromBody) && fromBody >= 0) return Math.ceil(fromBody * 1000);
  const fromHeader = Number(headers.get('retry-after'));
  if (Number.isFinite(fromHeader) && fromHeader >= 0) return Math.ceil(fromHeader * 1000);
  return 2000;
};

/**
 * Group version-first release summaries (e.g., "1.0.0: iOS, iPadOS") by version,
 * deduplicating platforms.
 * Returns null if the format doesn't match (not a version-first list).
 * @param {string[]} versionRows
 * @returns {string|null}
 */
function formatVersionGroups(versionRows) {
  const ordered = [];
  const index = new Map();
  for (const row of versionRows) {
    const match = row.match(/^(((?:\d+\.){2,}\d+|\d+\.\d+)(?:\s*(?:beta|rc|public beta|preview|seed)(?:\s*\d+)?)?)(?:\s*(?:-|:)\s*([^\n]+))?$/i);
    if (!match) return null;
    const [, version, , platformsText = ''] = match;
    const platformList = (platformsText || '')
      .split(/\s*(?:,|\band\b)\s*/i)
      .map((platform) => platform.trim())
      .filter(Boolean);
    if (!index.has(version)) {
      index.set(version, ordered.length);
      ordered.push({ version, platforms: [] });
    }
    const entry = ordered[index.get(version)];
    for (const platform of platformList) {
      if (!entry.platforms.includes(platform)) entry.platforms.push(platform);
    }
  }
  return ordered.map(({ version, platforms }) => `${version}: ${platforms.join(', ')}`).join('\n');
}

/**
 * Group platform/version pairs; return null when none are found.
 * @param {string} text
 * @returns {string|null}
 */
function formatMixedPlatformVersions(text) {
  const matches = [...text.matchAll(/\b([A-Za-z]+(?:OS|OSX))\s+(((?:\d+\.){2,}\d+|\d+\.\d+)(?:\s*(?:beta|rc|public beta|preview|seed)(?:\s*\d+)?)?)(?:\s*\([^)]*\))?/gi)];
  if (matches.length === 0) return null;

  const ordered = [];
  const index = new Map();
  for (const match of matches) {
    const [, platform, version] = match;
    if (!index.has(version)) {
      index.set(version, ordered.length);
      ordered.push({ version, platforms: [] });
    }
    const entry = ordered[index.get(version)];
    if (!entry.platforms.includes(platform)) entry.platforms.push(platform);
  }
  return ordered.map(({ version, platforms }) => `${version}: ${platforms.join(', ')}`).join('\n');
}

/**
 * Build top-level message content, including any role or user pings.
 *
 * Mentions inside an embed are inert text — Discord never notifies from embed fields. The
 * mention has to be in the message's top-level `content`, and `allowed_mentions` has to
 * permit it, or it renders as a highlighted-but-silent mention.
 *
 * @param {{roles?: string[], users?: string[], text?: string}} options - Ping settings
 * @param {string} summary - Text for the message body
 * @param {boolean} summarize - Whether to select the most relevant sentences
 * @param {boolean} isReleaseFeed - Whether to group platform release versions
 * @param {'plain'|'bulleted'} contentStyle - Message body layout
 * @returns {string|undefined} Message content, or undefined when empty
 */
export function mentionContent({ roles = [], users = [], text = '' } = {}, summary = '', summarize = false, isReleaseFeed = false, contentStyle = CONTENT_STYLE.PLAIN) {
  const mentions = [
    ...(roles ?? []).map((id) => `<@&${id}>`),
    ...(users ?? []).map((id) => `<@${id}>`)
  ];
  const pings = [...mentions, text].filter(Boolean).join(' ');
  // Reserve space for pings + newline (\n) if pings exist
  const pingOffset = pings.length > 0 ? pings.length + 1 : 0;
  const availableBodyChars = Math.max(0, LIMITS.CONTENT - pingOffset);
  const targetLength = availableBodyChars;
  let formattedSummary = summary ?? '';

  const lines = formattedSummary.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const singleItemTitleBody = lines.length === 2 && lines[0] && lines[1];

  if (!isReleaseFeed && singleItemTitleBody && contentStyle !== CONTENT_STYLE.BULLETED) {
    const [title, ...bodyLines] = lines;
    const body = bodyLines.join('\n');
    const clippedTitle = clip(title, LIMITS.TITLE) ?? '';
    const displayTitle = clippedTitle;
    let finalBody = body;
    const bodyTarget = Math.max(0, LIMITS.CONTENT - (pings.length > 0 ? pings.length + 1 + displayTitle.length + 2 : displayTitle.length + 2));

    if (summarize) {
      const sentenceCount = splitSentences(body).length;
      const summaryCount = sentenceCount <= 1 ? 1 : Math.min(sentenceCount, 4);
      finalBody = algorithmicSummarize(body, summaryCount);
    }
    if (finalBody.length > bodyTarget) finalBody = clipAtSentence(finalBody, bodyTarget) ?? '';

    const output = `${pings ? `${pings}` : ''} ${displayTitle}${finalBody ? `\n\n${finalBody}` : ''}`.trim();
    return output || undefined;
  }

  const rows = formattedSummary.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (isReleaseFeed) {
    const versionish = /((?:\d+\.){2,}\d+|\d+\.\d+)(?:\s*(?:beta|rc|public beta|preview|seed)(?:\s*\d+)?)?/i;
    const isVersionFirstRelease = rows.length > 0 && rows.every((line) => new RegExp(`^${versionish.source}(?:\\s*(?:-|:)\\s*.*)?$`, 'i').test(line));
    if (isVersionFirstRelease) {
      const grouped = formatVersionGroups(rows);
      if (grouped) formattedSummary = grouped;
    } else {
      const grouped = formatMixedPlatformVersions(formattedSummary);
      if (grouped) formattedSummary = grouped;
    }
  }

  if (summarize && !isReleaseFeed && contentStyle !== CONTENT_STYLE.BULLETED) {
    const totalSentencesCount = splitSentences(formattedSummary).length;
    const calculatedBounds = totalSentencesCount <= 1 ? 1 : Math.min(totalSentencesCount, 4);
    formattedSummary = algorithmicSummarize(formattedSummary, calculatedBounds);
  }
  if (contentStyle === CONTENT_STYLE.BULLETED) {
    formattedSummary = formattedSummary.split('\n').map((line) => line ? `• ${line}` : line).join('\n');
  }
  if (formattedSummary.length > targetLength) formattedSummary = clipAtSentence(formattedSummary, targetLength) ?? '';
  if (pings.length > 0 && formattedSummary.length > 0) {
    return `${pings}\n${formattedSummary}`;
  }
  return formattedSummary || pings || undefined;
}

/**
 * Allow only the configured role and user mentions.
 * @param {{roles?: string[], users?: string[]}} options
 * @returns {{parse: string[], roles?: string[], users?: string[]}}
 */
export function allowedMentionsFor({ roles = [], users = [] } = {}) {
  const allowed = { parse: [] };
  if (roles.length > 0) allowed.roles = roles;
  if (users.length > 0) allowed.users = users;
  return allowed;
}

/**
 * Split text while preserving common abbreviations and decimals.
 * @param {string} textString
 * @returns {string[]}
 */
function splitSentences(textString) {
  if (!textString) return [];

  // Known honorifics/abbreviations that do not terminate a sentence
  const abbrevRegex = /^(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|No|Vol|Inc|Co|Ltd|Dept|Approx|Apt|Gen|Gov|Sgt|Capt|Cmdr|Col|Maj|Lt)$/i;

  // Split pattern matches terminal punctuation (. ! ?) under valid sentence-ending conditions:
  // 1. Lookbehind ensures punctuation isn't part of a decimal number (?<!\d)
  // 2. Lookahead checks for trailing quotes/brackets, whitespace, or end of string
  const splitRegex = /(?<=[.!?])(?=['"”’)]*\s+|$)/g;

  const rawTokens = textString.split(splitRegex);
  const sentences = [];
  let buffer = '';

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i];
    buffer = buffer ? `${buffer}${token}` : token;

    const trimmedBuffer = buffer.trim();
    if (!trimmedBuffer) continue;

    // Extract the final word before the terminal punctuation mark
    const lastWordMatch = trimmedBuffer.match(/(\b[\w]+)\.[ '"”’)]*$/);

    if (lastWordMatch && i < rawTokens.length - 1) {
      const lastWord = lastWordMatch[1];

      // Condition A: Single letter initials (e.g., "J.", "U.S.")
      const isSingleInitial = lastWord.length === 1 && /[A-Za-z]/.test(lastWord);

      // Condition B: Standard abbreviations (e.g., "Dr.", "Mr.")
      const isAbbrev = abbrevRegex.test(lastWord);

      if (isSingleInitial || isAbbrev) {
        // Do not split here; merge with next token
        continue;
      }
    }

    sentences.push(trimmedBuffer);
    buffer = '';
  }

  return sentences;
}

/**
 * Clip at a sentence or line boundary when possible.
 * @param {*} value
 * @param {number} max
 * @returns {string|undefined}
 */
function clipAtSentence(value, max) {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  if (text.length <= max) return text;

  const clipped = clip(text, max);
  const prefix = clipped.slice(0, -1).trimEnd();
  const candidates = [];
  const completeSentences = [];
  for (const sentence of splitSentences(prefix)) {
    if (!/[.!?]["'”’)]*$/.test(sentence)) break;
    completeSentences.push(sentence.trim());
  }
  if (completeSentences.length > 0) candidates.push(completeSentences.join('\n'));

  const lastLineBreak = prefix.lastIndexOf('\n');
  if (lastLineBreak >= 0) candidates.push(prefix.slice(0, lastLineBreak).trimEnd());

  const minimumUsefulLength = Math.floor(max / 2);
  const boundary = candidates
    .filter((candidate) => candidate.length >= minimumUsefulLength)
    .sort((left, right) => right.length - left.length)[0];
  return boundary || clipped;
}

/**
 * Select relevant original sentences using word frequency and length.
 * @param {string} textString
 * @param {number} [sentenceCount=2]
 * @returns {string}
 */
function algorithmicSummarize(textString, sentenceCount = 2) {
  if (!textString || textString.trim() === '') return '';
  // Define common words to ignore (stop words) so they don't skew the scoring
  const stopWords = new Set([
    'the', 'a', 'an', 'and', 'but', 'or', 'for', 'nor', 'on', 'at', 
    'to', 'from', 'by', 'of', 'in', 'is', 'it', 'that', 'this', 'with', 'was', 'as'
  ]);

  // Clean the text and tokenize into individual words to calculate global frequency
  const words = textString.toLowerCase().match(/\b[a-z0-9']+\b/g) || [];
  const wordFrequencies = {};
  let maxFrequency = 0;
  words.forEach(word => {
    if (!stopWords.has(word)) {
      wordFrequencies[word] = (wordFrequencies[word] || 0) + 1;
      if (wordFrequencies[word] > maxFrequency) {
        maxFrequency = wordFrequencies[word];
      }
    }
  });
  // Normalize frequencies between 0 and 1 so long articles don't break the math
  if (maxFrequency > 0) {
    for (const word in wordFrequencies) {
      wordFrequencies[word] /= maxFrequency;
    }
  }

  const sentences = splitSentences(textString);
  const sentenceScores = [];
  // 4. Score each sentence by adding up the normalized weights of its words
  sentences.forEach((sentence, index) => {
    const sentenceWords = sentence.toLowerCase().match(/\b[a-z0-9']+\b/g) || [];
    let score = 0;
    sentenceWords.forEach(word => {
      if (wordFrequencies[word]) {
        score += wordFrequencies[word];
      }
    });
    score /= Math.sqrt(sentenceWords.length || 1);
    // Save the original sentence text, its score, and its original order index
    sentenceScores.push({ text: sentence.trim(), score, index });
  });

  // Sort sentences by score to find the most important ones
  const topSentences = sentenceScores
    .sort((a, b) => b.score - a.score)
    .slice(0, sentenceCount);
  // Re-sort the top sentences back into their original chronological order
  const finalSummary = topSentences
    .sort((a, b) => a.index - b.index)
    .map(s => s.text)
    .join('\n');
  return finalSummary;
}

/**
 * POST embeds to a Discord webhook, batched, with rate-limit awareness.
 *
 * Splits embeds into messages respecting both the per-message embed cap (10)
 * and the total character budget (6000 per message). Handles 429 rate limits
 * with exponential backoff.
 *
 * @param {string} webhookUrl - Discord webhook URL
 * @param {object[]} embeds - Array of embed objects to post
 * @param {object} [options] - Message, webhook, retry, and logging settings
 * @returns {Promise<{messages: number, embeds: number}>} Count of posted messages and embeds
 */
export async function postEmbeds(webhookUrl, embeds, {
  content,
  allowedMentions,
  username,
  avatarUrl,
  threadId,
  fetchImpl = fetch,
  sleep = sleepDefault,
  now = () => Date.now(),
  maxRetries = 5,
  minGapMs = 1300,
  maxSleepMs = 60_000,
  dryRun = false,
  log = () => {},
} = {}) {
  if (embeds.length === 0) return { messages: 0, embeds: 0 };
  const target = assertWebhookUrl(webhookUrl);
  const batches = batchEmbeds(embeds.map(sanitizeEmbed));
  const endpoint = new URL(target);
  // Wait=true surfaces creation failures instead of fire-and-forget
  endpoint.searchParams.set('wait', 'true');
  if (threadId) endpoint.searchParams.set('thread_id', String(threadId));

  let messages = 0;
  for (const [index, batch] of batches.entries()) {
    const payload = compact({
      // Only the first message carries the mention; splitting by character budget must not ping twice.
      content: index === 0 ? content : undefined,
      username: clip(username, 80),
      avatar_url: avatarUrl,
      embeds: batch,
      // Untrusted feed content cannot ping. Default-deny with explicit allowlist only.
      allowed_mentions: allowedMentions ?? { parse: [] },
    });

    if (dryRun) {
      log(`  [dry-run] would POST ${batch.length} embed(s)`);
      messages++;
      continue;
    }

    const key = webhookKey(target);
    for (let attempt = 0; ; attempt++) {
      const res = await paced(key, minGapMs, sleep, () => fetchImpl(endpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'rss-discord-bot/1.0',
          'Accept': 'application/json'
        },
        body: JSON.stringify(payload),
        redirect: 'follow',
      }), now);

      if (res.status === 429) {
        let body; try { body = await res.json(); } catch { body = undefined; }
        if (attempt >= maxRetries) throw new DiscordError(429, body ?? 'rate limited, retries exhausted');
        // 40062 is the service-resource limiter, not the per-route bucket: its retry_after
        // under-reports the real window. Escalate past the advertised value.
        const floor = body?.code === 40062 ? 5000 * 2 ** attempt : 0;
        const wait = Math.min(Math.max(retryAfterMs(res.headers, body), floor) + 250, maxSleepMs);
        log(`  429${body?.code ? ` (code ${body.code})` : ''}, waiting ${wait}ms (attempt ${attempt + 1}/${maxRetries})`);
        await sleep(wait);
        continue;
      }

      if (res.status >= 500) {
        if (attempt >= maxRetries) throw new DiscordError(res.status, await res.text().catch(() => ''));
        const wait = Math.min(1000 * 2 ** attempt, maxSleepMs);
        log(`  ${res.status} from Discord, waiting ${wait}ms (attempt ${attempt + 1}/${maxRetries})`);
        await sleep(wait);
        continue;
      }

      // 202 Accepted is unexpected (we use wait=true for 200). Still retry with backoff;
      // the exhaustion check prevents infinite loops in case of a broken endpoint.
      if (res.status === 202) {
        if (attempt >= maxRetries) throw new DiscordError(202, 'accepted with no body, retries exhausted');
        const wait = Math.min(1000 * 2 ** attempt, maxSleepMs);
        log(`  202 Accepted — no body, waiting ${wait}ms (attempt ${attempt + 1}/${maxRetries})`);
        await sleep(wait);
        continue;
      }

      if (!res.ok) throw new DiscordError(res.status, await res.text().catch(() => ''));

      messages++;
      // Proactively yield when the rate-limit bucket is exhausted
      if (res.headers.get('x-ratelimit-remaining') === '0') {
        const resetAfter = Number(res.headers.get('x-ratelimit-reset-after'));
        if (Number.isFinite(resetAfter) && resetAfter > 0) await sleep(Math.min(resetAfter * 1000 + 100, maxSleepMs));
      }
      break;
    }
  }

  return { messages, embeds: embeds.length };
}
