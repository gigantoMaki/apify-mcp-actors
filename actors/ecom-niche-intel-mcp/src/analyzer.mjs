import net from 'node:net';
import dns from 'node:dns/promises';

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15000;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'your', 'this', 'that', 'from', 'into', 'our',
  'are', 'you', 'all', 'new', 'set', 'pack', 'kit', 'pdf', 'png', 'svg', 'jpg',
  'of', 'in', 'to', 'on', 'by', 'at', 'as', 'or', 'an', 'a', 'is', 'it', 'be',
]);

const HIGH_CONVERTING_MODIFIERS = [
  'instant download', 'template', 'printable', 'bundle', 'editable',
  'google sheets', 'excel', 'notion', 'canva', 'dashboard', 'tracker', 'planner',
];

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function extractMappedIpv4(ipv6) {
  const lower = ipv6.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const tail = lower.slice(7);
  if (net.isIP(tail) === 4) return tail;
  const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function isPrivateIpv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::' || lower === '0:0:0:0:0:0:0:1') return true;
  const mapped = extractMappedIpv4(lower);
  if (mapped) return isPrivateIpv4(mapped);
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith('ff')) return true;
  return false;
}

export function isPrivateIpAddress(address) {
  const clean = String(address || '').trim().replace(/^\[|\]$/g, '');
  const kind = net.isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind === 6) return isPrivateIpv6(clean);
  return false;
}

export async function assertSafeUrl(rawUrl, options = {}) {
  const { allowPrivateHosts = false, resolveDns = true } = options;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: { code: 'INVALID_URL', message: 'listingUrl must be a non-empty string.' } };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: { code: 'INVALID_URL', message: `Malformed URL: ${rawUrl}` } };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: { code: 'INVALID_URL', message: `Unsupported scheme "${parsed.protocol}"; only http:// and https:// are allowed.` },
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: { code: 'INVALID_URL', message: 'Credentials embedded in URL are not allowed.' } };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) {
    return { ok: false, error: { code: 'INVALID_URL', message: 'URL hostname is empty.' } };
  }

  if (!allowPrivateHosts) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return { ok: false, error: { code: 'INVALID_URL', message: `Blocked private/local hostname: ${host}` } };
    }

    if (net.isIP(host) !== 0) {
      if (isPrivateIpAddress(host)) {
        return { ok: false, error: { code: 'INVALID_URL', message: `Blocked private/internal IP: ${host}` } };
      }
    } else if (resolveDns) {
      try {
        const records = await dns.lookup(host, { all: true });
        for (const rec of records) {
          if (isPrivateIpAddress(rec.address)) {
            return {
              ok: false,
              error: { code: 'INVALID_URL', message: `Hostname ${host} resolved to blocked private IP ${rec.address}` },
            };
          }
        }
      } catch {
        // Unresolvable host will fail cleanly at fetch time.
      }
    }
  }

  return { ok: true, url: parsed.toString(), parsed };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const weight = idx - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

export function computePriceStats(prices) {
  const valid = prices
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return { min: 0, median: 0, p25: 0, p75: 0, max: 0, recommendedPriceUsd: 0 };
  }

  const min = round2(valid[0]);
  const max = round2(valid[valid.length - 1]);
  const p25 = round2(percentile(valid, 0.25));
  const median = round2(percentile(valid, 0.5));
  const p75 = round2(percentile(valid, 0.75));
  const recommendedPriceUsd = valid.length === 1 ? median : round2((median + p75) / 2);

  return { min, median, p25, p75, max, recommendedPriceUsd };
}

export function calculateMarginEstimate({ grossPriceUsd, targetCostUsd = 0, marketplace = 'etsy' }) {
  const gross = Math.max(0, Number(grossPriceUsd) || 0);
  const cost = Math.max(0, Number(targetCostUsd) || 0);
  const market = String(marketplace || 'etsy').toLowerCase();

  let estPlatformFeesUsd = 0;
  if (gross > 0) {
    if (market === 'etsy') {
      // Explicit Etsy fee formula: 6.5% transaction + $0.20 listing + (3% + $0.25) payment processing
      estPlatformFeesUsd = round2(gross * 0.065 + 0.2 + gross * 0.03 + 0.25);
    } else if (market === 'shopify') {
      // Shopify standard payment processing: 2.9% + $0.30
      estPlatformFeesUsd = round2(gross * 0.029 + 0.3);
    } else {
      // Generic marketplace / payment rail: 3.0%
      estPlatformFeesUsd = round2(gross * 0.03);
    }
  }

  const netProfitUsd = round2(gross - estPlatformFeesUsd - cost);
  const netMarginPct = gross > 0 ? round2((netProfitUsd / gross) * 100) : 0;

  return {
    grossPriceUsd: round2(gross),
    estPlatformFeesUsd,
    netProfitUsd,
    netMarginPct,
  };
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

export function extractKeywordGaps(listings, query = '') {
  const queryLower = String(query || '').toLowerCase().trim();
  const termStats = new Map();
  const sampleSize = Math.max(1, listings.length);

  for (const item of listings) {
    const reviewWeight = Math.max(1, Math.log10((Number(item.reviews) || 0) + 10));
    const ratingWeight = Number(item.rating) >= 4.7 ? 1.2 : 1.0;
    const seenInItem = new Set();

    const tags = Array.isArray(item.tags) ? item.tags : [];
    for (const rawTag of tags) {
      const term = String(rawTag || '').toLowerCase().trim();
      if (term.length >= 3 && term !== queryLower && !seenInItem.has(term)) {
        seenInItem.add(term);
        const cur = termStats.get(term) || { frequency: 0, demandScore: 0 };
        cur.frequency += 1;
        cur.demandScore += reviewWeight * ratingWeight;
        termStats.set(term, cur);
      }
    }

    const words = tokenize(item.title);
    for (let i = 0; i < words.length - 1; i += 1) {
      const bigram = `${words[i]} ${words[i + 1]}`;
      if (bigram !== queryLower && !seenInItem.has(bigram)) {
        seenInItem.add(bigram);
        const cur = termStats.get(bigram) || { frequency: 0, demandScore: 0 };
        cur.frequency += 1;
        cur.demandScore += reviewWeight * ratingWeight * 0.85;
        termStats.set(bigram, cur);
      }
    }
  }

  const gaps = [];
  for (const [term, stat] of termStats.entries()) {
    const saturation = stat.frequency / sampleSize;
    // Sweet spot: proven demand with low-to-moderate saturation (< 0.65)
    const scarcityBonus = saturation <= 0.6 ? (1.15 - saturation * 0.5) : 0.7;
    const rawOpp = stat.demandScore * scarcityBonus * 25;
    const opportunityScore = Math.max(1, Math.min(100, Math.round(rawOpp)));
    gaps.push({
      term,
      frequency: stat.frequency,
      opportunityScore,
    });
  }

  gaps.sort((a, b) => b.opportunityScore - a.opportunityScore || a.term.localeCompare(b.term));
  return gaps.slice(0, 12);
}

export function scoreListingTitle(title, query = '') {
  const clean = String(title || '').trim();
  if (!clean) return 0;

  let score = 20;
  // Optimal marketplace title length (50-140 chars)
  if (clean.length >= 50 && clean.length <= 140) score += 30;
  else if (clean.length >= 30 && clean.length < 50) score += 18;
  else if (clean.length > 140) score += 15;
  else score += 8;

  const lower = clean.toLowerCase();
  if (query && lower.includes(String(query).toLowerCase().trim())) {
    score += 20;
  } else {
    score += 10;
  }

  const matchedModifiers = HIGH_CONVERTING_MODIFIERS.filter((m) => lower.includes(m)).length;
  score += Math.min(20, matchedModifiers * 7);

  // Penalize ALL CAPS shouting or repeated commas
  const upperRatio = (clean.replace(/[^A-Z]/g, '').length) / Math.max(1, clean.replace(/[^A-Za-z]/g, '').length);
  if (upperRatio > 0.6) score -= 15;
  if ((clean.match(/,/g) || []).length > 6) score -= 10;

  // Reward clear benefit/format separation
  if (clean.split(/\s+/).length >= 6) score += 10;

  return Math.max(0, Math.min(100, Math.round(score)));
}

function buildRecommendations({ marketplace, priceStats, marginEstimate, keywordGaps, titleScore, sampleSize }) {
  const recs = [];
  if (priceStats.recommendedPriceUsd > 0) {
    recs.push(
      `Anchor list price near $${priceStats.recommendedPriceUsd.toFixed(2)} (between median $${priceStats.median.toFixed(2)} and P75 $${priceStats.p75.toFixed(2)}) to avoid bottom-tier price competition.`,
    );
  }
  if (marginEstimate.netMarginPct < 40 && marginEstimate.grossPriceUsd > 0) {
    recs.push(
      `Net margin on ${marketplace} is ${marginEstimate.netMarginPct}% after $${marginEstimate.estPlatformFeesUsd.toFixed(2)} fees; bundle add-ons or raise price to exceed 50% net margin.`,
    );
  } else if (marginEstimate.grossPriceUsd > 0) {
    recs.push(
      `Healthy ${marginEstimate.netMarginPct}% net margin ($${marginEstimate.netProfitUsd.toFixed(2)}/order after $${marginEstimate.estPlatformFeesUsd.toFixed(2)} ${marketplace} fees) supports paid/promo discounting.`,
    );
  }
  if (keywordGaps.length > 0) {
    const topTerms = keywordGaps.slice(0, 3).map((k) => `"${k.term}"`).join(', ');
    recs.push(`Target under-saturated high-opportunity keywords in title & tags: ${topTerms}.`);
  }
  if (titleScore < 75) {
    recs.push('Strengthen listing title to 60-130 chars with front-loaded buyer intent keyword + format qualifier (e.g. "Instant Download", "Template").');
  }
  if (sampleSize < 5) {
    recs.push('Supply 5-20 competitor listings for higher statistical confidence on P25/P75 price bands.');
  }
  return recs;
}

function decodeHtml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function getMetaContent(html, attrName, attrValue) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const reAttr = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    const m = tag.match(reAttr);
    if (m && (m[1] || m[2] || '').toLowerCase() === attrValue.toLowerCase()) {
      const c = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (c) return decodeHtml(c[1] || c[2] || '');
    }
  }
  return '';
}

function parseListingHtml(html) {
  const source = String(html || '');
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const h1Match = source.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = decodeHtml((titleMatch ? titleMatch[1] : '') || (h1Match ? h1Match[1].replace(/<[^>]*>/g, ' ') : ''));

  let price = 0;
  const metaPrice = getMetaContent(source, 'property', 'product:price:amount')
    || getMetaContent(source, 'name', 'twitter:data1');
  if (metaPrice) {
    const parsed = Number.parseFloat(metaPrice.replace(/[^0-9.]/g, ''));
    if (Number.isFinite(parsed) && parsed > 0) price = parsed;
  }
  if (!price) {
    const dollarMatch = source.match(/\$\s*([0-9]+(?:\.[0-9]{1,2})?)/);
    if (dollarMatch) price = Number.parseFloat(dollarMatch[1]);
  }

  const currency = getMetaContent(source, 'property', 'product:price:currency') || 'USD';
  const keywordsRaw = getMetaContent(source, 'name', 'keywords');
  const tags = keywordsRaw
    ? keywordsRaw.split(',').map((t) => t.trim()).filter(Boolean)
    : [];

  let reviews = 0;
  const revMatch = source.match(/([0-9,]+)\s+reviews?/i);
  if (revMatch) reviews = Number.parseInt(revMatch[1].replace(/,/g, ''), 10) || 0;

  let rating = 0;
  const ratMatch = source.match(/([0-5]\.[0-9])\s*(?:stars?|out of 5)/i);
  if (ratMatch) rating = Number.parseFloat(ratMatch[1]) || 0;

  return { title, price, currency, reviews, rating, tags };
}

async function fetchListingHtml(startUrl, options = {}) {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safe = await assertSafeUrl(currentUrl, options);
    if (!safe.ok) return { ok: false, error: safe.error };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'ecom-niche-intel-mcp/1.0 (+https://apify.com)',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
      });
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        currentUrl = new URL(resp.headers.get('location'), currentUrl).toString();
        continue;
      }
      if (resp.status >= 400) {
        return { ok: false, error: { code: 'FETCH_ERROR', message: `Upstream returned HTTP ${resp.status}.` } };
      }
      const html = await resp.text();
      return { ok: true, finalUrl: currentUrl, html };
    } catch (err) {
      return { ok: false, error: { code: 'FETCH_ERROR', message: err?.message || 'Failed to fetch listing URL.' } };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: { code: 'TOO_MANY_REDIRECTS', message: `Exceeded ${MAX_REDIRECTS} redirects.` } };
}

const SUPPORTED_MARKETPLACES = new Set(['etsy', 'shopify', 'generic']);
const SUPPORTED_CURRENCIES = new Set(['USD']);

function validateMarketplaceAndCost(marketplace, targetCostUsd) {
  const market = marketplace == null || marketplace === '' ? 'etsy' : String(marketplace).toLowerCase().trim();
  if (!SUPPORTED_MARKETPLACES.has(market)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: `Unsupported marketplace "${marketplace}"; expected one of: etsy, shopify, generic.`,
      },
    };
  }
  const cost = targetCostUsd == null ? 0 : Number(targetCostUsd);
  if (!Number.isFinite(cost) || cost < 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'targetCostUsd must be a non-negative finite number.',
      },
    };
  }
  return { ok: true, market, cost };
}

function normalizeCurrency(raw) {
  const clean = raw == null || String(raw).trim() === '' ? 'USD' : String(raw).trim().toUpperCase();
  if (clean === '$') return 'USD';
  return clean;
}

export async function analyzeNiche(input = {}, options = {}) {
  const {
    query = '',
    listings = [],
    targetCostUsd = 0,
    marketplace = 'etsy',
  } = input;

  const cleanQuery = String(query || '').trim();
  if (!cleanQuery || cleanQuery.length > 120) {
    return {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'query is required and must be 1-120 characters for analyze_niche.' },
    };
  }

  const common = validateMarketplaceAndCost(marketplace, targetCostUsd);
  if (!common.ok) return common;
  const { market, cost } = common;

  const normalizedListings = Array.isArray(listings) ? listings.filter((l) => l && typeof l === 'object') : [];
  if (normalizedListings.length === 0) {
    return {
      ok: false,
      error: {
        code: 'NO_LISTINGS',
        message:
          'analyze_niche requires at least 1 USD listing in listings[] ({ title, price, currency?: "USD" }); query-only scraping is not supported. Provide BYO listings[] or use audit_listing with a public listingUrl.',
      },
    };
  }

  const seenCurrencies = new Set();
  for (let i = 0; i < normalizedListings.length; i += 1) {
    const item = normalizedListings[i];
    const title = String(item.title || '').trim();
    const price = Number(item.price);
    if (!title || !Number.isFinite(price) || price <= 0) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: `listings[${i}] must include a non-empty title and positive numeric price.`,
        },
      };
    }
    const cur = normalizeCurrency(item.currency);
    seenCurrencies.add(cur);
    if (!SUPPORTED_CURRENCIES.has(cur)) {
      return {
        ok: false,
        error: {
          code: 'UNSUPPORTED_CURRENCY',
          message: `Unsupported currency "${cur}" in listings[${i}]; margin and fee calculations currently support USD listings only.`,
        },
      };
    }
  }
  if (seenCurrencies.size > 1) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_CURRENCY',
        message: `Mixed currencies (${Array.from(seenCurrencies).join(', ')}) are not supported; supply all listings in USD.`,
      },
    };
  }

  const priceStats = computePriceStats(normalizedListings.map((l) => l.price));
  const marginEstimate = calculateMarginEstimate({
    grossPriceUsd: priceStats.recommendedPriceUsd,
    targetCostUsd: cost,
    marketplace: market,
  });
  const keywordGaps = extractKeywordGaps(normalizedListings, cleanQuery);

  const avgTitleScore = Math.round(
    normalizedListings.reduce((acc, item) => acc + scoreListingTitle(item.title, cleanQuery), 0) /
      normalizedListings.length,
  );

  const topRecommendations = buildRecommendations({
    marketplace: market,
    priceStats,
    marginEstimate,
    keywordGaps,
    titleScore: avgTitleScore,
    sampleSize: normalizedListings.length,
  });

  if (typeof options.charge === 'function') {
    await options.charge('niche_report', 1);
  }

  return {
    ok: true,
    mode: 'analyze_niche',
    query: cleanQuery,
    marketplace: market,
    sampleSize: normalizedListings.length,
    priceStats,
    marginEstimate,
    keywordGaps,
    titleScore: avgTitleScore,
    topRecommendations,
  };
}

export async function auditListing(input = {}, options = {}) {
  const {
    listingUrl = '',
    targetCostUsd = 0,
    marketplace = 'etsy',
  } = input;

  const common = validateMarketplaceAndCost(marketplace, targetCostUsd);
  if (!common.ok) {
    return { ok: false, listingUrl: listingUrl || '', error: common.error };
  }
  const { market, cost } = common;

  const safe = await assertSafeUrl(listingUrl, { allowPrivateHosts: Boolean(options.allowPrivateHosts) });
  if (!safe.ok) {
    return { ok: false, listingUrl: listingUrl || '', error: safe.error };
  }

  const fetched = await fetchListingHtml(safe.url, { allowPrivateHosts: Boolean(options.allowPrivateHosts) });
  if (!fetched.ok) {
    return { ok: false, listingUrl: safe.url, error: fetched.error };
  }

  const parsed = parseListingHtml(fetched.html);
  const currency = normalizeCurrency(parsed.currency);
  if (!SUPPORTED_CURRENCIES.has(currency)) {
    return {
      ok: false,
      listingUrl: fetched.finalUrl,
      error: {
        code: 'UNSUPPORTED_CURRENCY',
        message: `Unsupported listing currency "${currency}"; USD fee and margin calculations require USD listings.`,
      },
    };
  }
  const listings = [parsed];
  const priceStats = computePriceStats([parsed.price]);
  const marginEstimate = calculateMarginEstimate({
    grossPriceUsd: priceStats.recommendedPriceUsd,
    targetCostUsd: cost,
    marketplace: market,
  });
  const keywordGaps = extractKeywordGaps(listings);
  const titleScore = scoreListingTitle(parsed.title);
  const topRecommendations = buildRecommendations({
    marketplace: market,
    priceStats,
    marginEstimate,
    keywordGaps,
    titleScore,
    sampleSize: 1,
  });

  if (typeof options.charge === 'function') {
    await options.charge('listing_audit', 1);
  }

  return {
    ok: true,
    mode: 'audit_listing',
    listingUrl: fetched.finalUrl,
    marketplace: market,
    sampleSize: 1,
    extractedListing: parsed,
    priceStats,
    marginEstimate,
    keywordGaps,
    titleScore,
    topRecommendations,
  };
}
