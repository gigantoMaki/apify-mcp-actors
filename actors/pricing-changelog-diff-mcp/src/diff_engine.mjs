import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_TIMEOUT_MS = 10_000; // 10s
const MAX_BATCH_TARGETS = 10;
const DEFAULT_CONCURRENCY = 3;
const USER_AGENT =
  'PricingChangelogDiffMCP/1.0 (+https://apify.com/techymaki/pricing-changelog-diff-mcp)';

const SEVERITY_SCORE = {
  none: 0,
  minor: 1,
  new_release: 2,
  major_pricing: 3,
};

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function isBlockedIpv6(rawIp) {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') {
    return true;
  }
  if (ip.startsWith('fe80:') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) {
    return true; // fc00::/7 ULA
  }
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
    return true;
  }
  return false;
}

function isBlockedIp(ip) {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isBlockedIpv4(clean);
  if (version === 6) return isBlockedIpv6(clean);
  return false;
}

export function validateTargetUrl(rawUrl, options = {}) {
  const { allowPrivateHosts = false } = options;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Invalid URL: url must be a non-empty string');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL scheme "${parsed.protocol}": only http and https are allowed`);
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // Unconditionally block cloud metadata endpoints even in local fixture test mode
  if (host === 'metadata.google.internal' || host.startsWith('169.254.')) {
    throw new Error(`SSRF blocked: cloud metadata host "${host}" is never allowed`);
  }

  if (allowPrivateHosts) {
    return parsed;
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`SSRF blocked: host "${host}" is not allowed`);
  }

  if (isBlockedIp(host)) {
    throw new Error(`SSRF blocked: private or metadata IP "${host}" is not allowed`);
  }

  return parsed;
}

async function assertSafeDns(hostname, allowPrivateHosts) {
  if (allowPrivateHosts) return;
  const clean = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(clean)) {
    if (isBlockedIp(clean)) {
      throw new Error(`SSRF blocked: private or metadata IP "${clean}" is not allowed`);
    }
    return;
  }
  const records = await dns.lookup(clean, { all: true });
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`SSRF blocked: DNS resolved "${clean}" to private IP "${rec.address}"`);
    }
  }
}

export async function fetchPageHtml(rawUrl, options = {}) {
  const {
    allowPrivateHosts = false,
    timeoutMs = MAX_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
  } = options;

  const parsed = validateTargetUrl(rawUrl, { allowPrivateHosts });
  await assertSafeDns(parsed.hostname, allowPrivateHosts);

  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs) || MAX_TIMEOUT_MS, 500), MAX_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
      },
    });

    // Re-check final URL after redirects against SSRF rules
    if (res.url) {
      const finalUrl = validateTargetUrl(res.url, { allowPrivateHosts });
      await assertSafeDns(finalUrl.hostname, allowPrivateHosts);
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${parsed.toString()}`);
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error(`Response exceeds ${maxBytes} byte cap`);
    }

    const reader = res.body?.getReader();
    if (!reader) {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new Error(`Response exceeds ${maxBytes} byte cap`);
      }
      return { html: text, status: res.status, finalUrl: res.url || parsed.toString() };
    }

    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        throw new Error(`Response exceeds ${maxBytes} byte cap`);
      }
      chunks.push(Buffer.from(value));
    }

    return {
      html: Buffer.concat(chunks).toString('utf8'),
      status: res.status,
      finalUrl: res.url || parsed.toString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&copy;/gi, '©');
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripBoilerplateAndNoise(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|header|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\sdata-(?:nonce|ts|timestamp|request-id|build-id)="[^"]*"/gi, '')
    .replace(/\snonce="[^"]*"/gi, '')
    .replace(/\bUpdated:\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/gi, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '');
}

function parsePriceMatches(blockText) {
  const matches = [];
  const regex = /(\$|€|£)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:\/\s*(mo|month|yr|year|annual|annually)|per\s+(month|year))?/gi;
  let m;
  while ((m = regex.exec(blockText)) !== null) {
    const currency = m[1];
    const amount = Number.parseFloat(m[2].replace(/,/g, ''));
    const unit = (m[3] || m[4] || '').toLowerCase();
    let cadence = 'unknown';
    if (unit.startsWith('mo')) cadence = 'monthly';
    else if (unit.startsWith('yr') || unit.startsWith('year') || unit.startsWith('ann')) cadence = 'annual';
    matches.push({
      raw: m[0].trim(),
      currency,
      amount,
      cadence,
    });
  }
  return matches;
}

function extractPricingTiers(cleanHtml) {
  const blockRegex = /<(article|section|div)\b[^>]*class="[^"]*(?:plan|tier|card|pricing-item)[^"]*"[^>]*>[\s\S]*?<\/\1>/gi;
  let blocks = cleanHtml.match(blockRegex) || [];
  if (blocks.length === 0) {
    blocks = cleanHtml.match(/<article\b[^>]*>[\s\S]*?<\/article>/gi) || [];
  }

  const tiers = [];
  const seen = new Set();

  for (const block of blocks) {
    const headingMatch = block.match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i);
    if (!headingMatch) continue;
    const name = stripTags(headingMatch[1]);
    if (!name || seen.has(name.toLowerCase())) continue;

    const text = stripTags(block);
    const prices = parsePriceMatches(text);
    if (prices.length === 0 && !/\bfree\b|\bcustom\b|\bcontact sales\b/i.test(text)) {
      continue;
    }

    const monthly =
      prices.find((p) => p.cadence === 'monthly')?.amount ??
      prices.find((p) => p.cadence === 'unknown')?.amount ??
      null;
    const annual = prices.find((p) => p.cadence === 'annual')?.amount ?? null;

    const ctaMatches = [...block.matchAll(/<(?:a|button)\b[^>]*>([\s\S]*?)<\/(?:a|button)>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);

    const features = [...block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);

    seen.add(name.toLowerCase());
    tiers.push({
      type: 'pricing_tier',
      name,
      monthly_price: monthly,
      annual_price: annual,
      raw_prices: prices.map((p) => p.raw),
      cta_labels: ctaMatches,
      features,
    });
  }

  return tiers;
}

function extractChangelogEntries(cleanHtml) {
  const blockRegex = /<(article|section|li)\b[^>]*class="[^"]*(?:release|changelog|entry|update)[^"]*"[^>]*>[\s\S]*?<\/\1>/gi;
  let blocks = cleanHtml.match(blockRegex) || [];
  if (blocks.length === 0) {
    blocks = cleanHtml.match(/<article\b[^>]*>[\s\S]*?<\/article>/gi) || [];
  }

  const entries = [];
  const seen = new Set();

  for (const block of blocks) {
    const headingMatch = block.match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i);
    if (!headingMatch) continue;
    const heading = stripTags(headingMatch[1]);
    if (!heading) continue;

    const timeMatch =
      block.match(/<time\b[^>]*datetime="([^"]+)"[^>]*>/i) ||
      block.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i) ||
      block.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    const date = timeMatch ? stripTags(timeMatch[1]) : null;

    const key = `${date || ''}|${heading.toLowerCase()}`;
    if (seen.has(key)) continue;

    const bullets = [...block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);

    seen.add(key);
    entries.push({
      type: 'changelog_entry',
      date,
      heading,
      bullets,
    });
  }

  return entries;
}

function resolveMode(requestedMode, url, pricingTiers, changelogEntries) {
  if (requestedMode === 'pricing' || requestedMode === 'changelog') {
    return requestedMode;
  }
  const lowerUrl = url.toLowerCase();
  if (/changelog|release|updates|whats-new/.test(lowerUrl) && changelogEntries.length > 0) {
    return 'changelog';
  }
  if (/pricing|plans|billing/.test(lowerUrl) && pricingTiers.length > 0) {
    return 'pricing';
  }
  if (pricingTiers.length > 0 && pricingTiers.some((t) => t.monthly_price !== null || t.annual_price !== null)) {
    return 'pricing';
  }
  if (changelogEntries.length > 0) {
    return 'changelog';
  }
  return 'pricing';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function snapshotPage(url, mode = 'auto', options = {}) {
  const { allowPrivateHosts = false, timeoutMs = MAX_TIMEOUT_MS, charge = null, skipCharge = false } = options;
  const normalizedMode = ['pricing', 'changelog', 'auto'].includes(mode) ? mode : 'auto';

  const { html, status, finalUrl } = await fetchPageHtml(url, { allowPrivateHosts, timeoutMs });
  const cleanHtml = stripBoilerplateAndNoise(html);
  const normalizedText = stripTags(cleanHtml);

  const pricingTiers = extractPricingTiers(cleanHtml);
  const changelogEntries = extractChangelogEntries(cleanHtml);
  const effectiveMode = resolveMode(normalizedMode, finalUrl, pricingTiers, changelogEntries);
  const structuredItems = effectiveMode === 'changelog' ? changelogEntries : pricingTiers;

  const canonicalPayload = JSON.stringify({
    mode: effectiveMode,
    structured_items: structuredItems,
    normalized_text: normalizedText,
  });
  const contentHash = sha256(canonicalPayload);

  if (typeof charge === 'function' && !skipCharge) {
    await charge('snapshot_page', 1);
  }

  return {
    ok: true,
    url: finalUrl,
    mode: effectiveMode,
    http_status: status,
    fetched_at: new Date().toISOString(),
    content_hash: contentHash,
    structured_items: structuredItems,
    normalized_text: normalizedText,
  };
}

function roundPct(value) {
  return Math.round(value * 100) / 100;
}

export async function diffSnapshots(previousSnapshot, currentUrlOrSnapshot, options = {}) {
  const { allowPrivateHosts = false, timeoutMs = MAX_TIMEOUT_MS, charge = null, mode = 'auto' } = options;

  if (!previousSnapshot || typeof previousSnapshot !== 'object') {
    throw new Error('previous_snapshot must be a snapshot object');
  }

  let currentSnapshot;
  if (typeof currentUrlOrSnapshot === 'string') {
    const targetMode = previousSnapshot.mode || mode || 'auto';
    currentSnapshot = await snapshotPage(currentUrlOrSnapshot, targetMode, {
      allowPrivateHosts,
      timeoutMs,
      skipCharge: true,
    });
  } else if (currentUrlOrSnapshot && typeof currentUrlOrSnapshot === 'object') {
    currentSnapshot = currentUrlOrSnapshot;
  } else {
    throw new Error('current_url_or_snapshot must be a URL string or snapshot object');
  }

  const prevHash = previousSnapshot.content_hash || '';
  const currHash = currentSnapshot.content_hash || '';
  const effectiveMode = currentSnapshot.mode || previousSnapshot.mode || 'pricing';

  if (effectiveMode === 'pricing') {
    const prevItemsCheck = Array.isArray(previousSnapshot.structured_items) ? previousSnapshot.structured_items : [];
    const currItemsCheck = Array.isArray(currentSnapshot.structured_items) ? currentSnapshot.structured_items : [];
    const prevByTier = new Map(prevItemsCheck.map((t) => [String(t.name || '').toLowerCase(), t]));
    for (const currTier of currItemsCheck) {
      const prevTier = prevByTier.get(String(currTier.name || '').toLowerCase());
      if (
        prevTier &&
        prevTier.currency &&
        currTier.currency &&
        String(prevTier.currency).trim().toUpperCase() !== String(currTier.currency).trim().toUpperCase()
      ) {
        throw new Error(
          `Incompatible currency comparison for tier "${currTier.name}": ${prevTier.currency} vs ${currTier.currency}.`
        );
      }
    }
  }

  if (typeof charge === 'function') {
    await charge('diff_check', 1);
  }

  if (prevHash && currHash && prevHash === currHash) {
    return {
      ok: true,
      url: currentSnapshot.url || previousSnapshot.url || null,
      mode: effectiveMode,
      changed: false,
      previous_hash: prevHash,
      current_hash: currHash,
      price_changes: [],
      added_tiers_or_entries: [],
      removed_tiers_or_entries: [],
      change_severity: 'none',
      summary: 'No changes detected (content hash unchanged).',
    };
  }

  const prevItems = Array.isArray(previousSnapshot.structured_items) ? previousSnapshot.structured_items : [];
  const currItems = Array.isArray(currentSnapshot.structured_items) ? currentSnapshot.structured_items : [];

  const priceChanges = [];
  const added = [];
  const removed = [];

  if (effectiveMode === 'pricing') {
    const prevMap = new Map(prevItems.map((t) => [String(t.name || '').toLowerCase(), t]));
    const currMap = new Map(currItems.map((t) => [String(t.name || '').toLowerCase(), t]));

    for (const [key, currTier] of currMap.entries()) {
      const prevTier = prevMap.get(key);
      if (!prevTier) {
        added.push(currTier);
        continue;
      }
      if (
        prevTier.monthly_price !== null &&
        currTier.monthly_price !== null &&
        prevTier.monthly_price !== currTier.monthly_price
      ) {
        const deltaPct =
          prevTier.monthly_price > 0
            ? roundPct(((currTier.monthly_price - prevTier.monthly_price) / prevTier.monthly_price) * 100)
            : null;
        priceChanges.push({
          tier: currTier.name,
          cadence: 'monthly',
          old_price: prevTier.monthly_price,
          new_price: currTier.monthly_price,
          delta_pct: deltaPct,
        });
      } else if (
        prevTier.annual_price !== null &&
        currTier.annual_price !== null &&
        prevTier.annual_price !== currTier.annual_price
      ) {
        const deltaPct =
          prevTier.annual_price > 0
            ? roundPct(((currTier.annual_price - prevTier.annual_price) / prevTier.annual_price) * 100)
            : null;
        priceChanges.push({
          tier: currTier.name,
          cadence: 'annual',
          old_price: prevTier.annual_price,
          new_price: currTier.annual_price,
          delta_pct: deltaPct,
        });
      }
    }

    for (const [key, prevTier] of prevMap.entries()) {
      if (!currMap.has(key)) {
        removed.push(prevTier);
      }
    }
  } else {
    const entryKey = (e) => `${e.date || ''}|${String(e.heading || e.name || '').toLowerCase()}`;
    const prevKeys = new Set(prevItems.map(entryKey));
    const currKeys = new Set(currItems.map(entryKey));

    for (const item of currItems) {
      if (!prevKeys.has(entryKey(item))) added.push(item);
    }
    for (const item of prevItems) {
      if (!currKeys.has(entryKey(item))) removed.push(item);
    }
  }

  let changeSeverity = 'minor';
  if (priceChanges.length > 0 || (effectiveMode === 'pricing' && (added.length > 0 || removed.length > 0))) {
    changeSeverity = 'major_pricing';
  } else if (effectiveMode === 'changelog' && added.length > 0) {
    changeSeverity = 'new_release';
  }

  const parts = [];
  if (priceChanges.length > 0) {
    parts.push(
      priceChanges
        .map((c) => `${c.tier}: ${c.old_price} -> ${c.new_price} (${c.delta_pct >= 0 ? '+' : ''}${c.delta_pct}%)`)
        .join('; ')
    );
  }
  if (added.length > 0) {
    parts.push(`Added ${added.length} ${effectiveMode === 'pricing' ? 'tier(s)' : 'release(s)'}`);
  }
  if (removed.length > 0) {
    parts.push(`Removed ${removed.length} ${effectiveMode === 'pricing' ? 'tier(s)' : 'release(s)'}`);
  }
  if (parts.length === 0) {
    parts.push('Minor copy or layout text change detected.');
  }

  return {
    ok: true,
    url: currentSnapshot.url || previousSnapshot.url || null,
    mode: effectiveMode,
    changed: true,
    previous_hash: prevHash,
    current_hash: currHash,
    price_changes: priceChanges,
    added_tiers_or_entries: added,
    removed_tiers_or_entries: removed,
    change_severity: changeSeverity,
    summary: parts.join(' | '),
  };
}

export async function batchCheckCompetitors(targets, options = {}) {
  const {
    allowPrivateHosts = false,
    timeoutMs = MAX_TIMEOUT_MS,
    charge = null,
    concurrency = DEFAULT_CONCURRENCY,
  } = options;

  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('targets must be a non-empty array');
  }
  if (targets.length > MAX_BATCH_TARGETS) {
    throw new Error(`Maximum of ${MAX_BATCH_TARGETS} targets allowed per batch_check_competitors call`);
  }

  const changedTargets = [];
  const errors = [];
  let checkedCount = 0;

  const limit = Math.min(Math.max(Number(concurrency) || DEFAULT_CONCURRENCY, 1), MAX_BATCH_TARGETS);
  let cursor = 0;

  async function worker() {
    while (cursor < targets.length) {
      const idx = cursor++;
      const target = targets[idx];
      if (!target || typeof target.url !== 'string') {
        errors.push({ index: idx, url: target?.url || null, error: 'Invalid target: url is required' });
        continue;
      }

      try {
        validateTargetUrl(target.url, { allowPrivateHosts });
        if (target.previous_snapshot && typeof target.previous_snapshot === 'object') {
          const diff = await diffSnapshots(target.previous_snapshot, target.url, {
            allowPrivateHosts,
            timeoutMs,
            charge,
            mode: target.mode || 'auto',
          });
          checkedCount += 1;
          if (diff.changed) {
            changedTargets.push({
              ...diff,
              severity_score: SEVERITY_SCORE[diff.change_severity] ?? 1,
            });
          }
        } else {
          const snap = await snapshotPage(target.url, target.mode || 'auto', {
            allowPrivateHosts,
            timeoutMs,
            charge,
          });
          checkedCount += 1;
          changedTargets.push({
            ok: true,
            url: snap.url,
            mode: snap.mode,
            changed: true,
            previous_hash: null,
            current_hash: snap.content_hash,
            price_changes: [],
            added_tiers_or_entries: snap.structured_items,
            removed_tiers_or_entries: [],
            change_severity: 'minor',
            severity_score: SEVERITY_SCORE.minor,
            summary: 'Initial baseline snapshot captured (no previous_snapshot provided).',
          });
        }
      } catch (err) {
        if (err && err.isBillingError) throw err;
        errors.push({
          index: idx,
          url: target.url,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, () => worker()));

  changedTargets.sort((a, b) => (b.severity_score || 0) - (a.severity_score || 0));

  return {
    ok: true,
    total_targets: targets.length,
    checked_count: checkedCount,
    changed_count: changedTargets.length,
    changed_targets: changedTargets,
    errors,
  };
}
