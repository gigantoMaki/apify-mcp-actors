import net from 'node:net';
import dns from 'node:dns/promises';

const VIEWPORT_MAP = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

const MAX_LINKS_CHECK = 25;
const LINK_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 5;
const CTA_PATTERN = /\b(start|get started|try|buy|sign up|signup|book|demo|pricing|free trial|subscribe|download|contact|join|shop|order|audit)\b/i;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast + reserved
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
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 ULA
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
  if (lower.startsWith('ff')) return true; // multicast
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
    return { ok: false, error: { code: 'INVALID_URL', message: 'URL must be a non-empty string.' } };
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
    return {
      ok: false,
      error: { code: 'INVALID_URL', message: 'Credentials embedded in URL are not allowed.' },
    };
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
      return {
        ok: false,
        error: { code: 'INVALID_URL', message: `Blocked private/local hostname: ${host}` },
      };
    }

    if (net.isIP(host) !== 0) {
      if (isPrivateIpAddress(host)) {
        return {
          ok: false,
          error: { code: 'INVALID_URL', message: `Blocked private/internal IP address: ${host}` },
        };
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
        // Unresolvable host will fail cleanly during fetch; do not mask as SSRF unless it resolves privately.
      }
    }
  }

  return { ok: true, url: parsed.toString(), parsed };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, ' '));
}

function getAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  if (!m) return '';
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

export function extractHtmlSignals(html, finalUrl) {
  const source = String(html || '');

  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : '';

  let description = '';
  let ogImage = '';
  const metaTags = source.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const name = getAttr(tag, 'name').toLowerCase();
    const prop = getAttr(tag, 'property').toLowerCase();
    const content = getAttr(tag, 'content');
    if (!description && name === 'description' && content) {
      description = content;
    }
    if (!ogImage && (prop === 'og:image' || name === 'og:image') && content) {
      ogImage = content;
    }
  }

  let canonical = '';
  const linkTags = source.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    const rel = getAttr(tag, 'rel').toLowerCase();
    if (rel.split(/\s+/).includes('canonical')) {
      canonical = getAttr(tag, 'href');
      break;
    }
  }

  const h1Matches = [...source.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const h1Count = h1Matches.length;
  const h1Text = h1Count > 0 ? stripTags(h1Matches[0][1]) : '';

  const formsCount = (source.match(/<form\b[^>]*>/gi) || []).length;

  const anchorMatches = [...source.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
  const ctas = [];
  const uniqueLinks = new Set();

  for (const match of anchorMatches) {
    const attrs = match[1] || '';
    const text = stripTags(match[2] || '');
    const rawHref = getAttr(`<a ${attrs}>`, 'href');
    const cls = getAttr(`<a ${attrs}>`, 'class');
    let resolvedHref = '';
    if (rawHref && !/^(mailto:|tel:|javascript:|#)/i.test(rawHref)) {
      try {
        const u = new URL(rawHref, finalUrl);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          resolvedHref = u.toString();
          uniqueLinks.add(resolvedHref);
        }
      } catch {
        // ignore invalid href
      }
    }

    const isCta = /cta|btn|button|primary/i.test(cls) || CTA_PATTERN.test(text);
    if (isCta && text) {
      ctas.push({
        text: text.slice(0, 100),
        href: resolvedHref || rawHref || '',
        visibleDesktop: true,
        visibleMobile: true,
      });
    }
  }

  const buttonMatches = [...source.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)];
  for (const match of buttonMatches) {
    const text = stripTags(match[2] || '');
    if (text && (CTA_PATTERN.test(text) || /submit/i.test(match[1] || ''))) {
      ctas.push({
        text: text.slice(0, 100),
        href: '',
        visibleDesktop: true,
        visibleMobile: true,
      });
    }
  }

  return {
    meta: {
      title,
      titleLen: title.length,
      description,
      descriptionLen: description.length,
      canonical,
      ogImage,
      h1Count,
      h1Text,
    },
    cro: {
      aboveFoldCtaCount: ctas.length,
      ctas: ctas.slice(0, 10),
      formsCount,
      horizontalOverflowMobile: false,
    },
    extractedLinks: [...uniqueLinks],
  };
}

async function fetchWithSsrfRedirects(startUrl, timeoutMs, options = {}) {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safe = await assertSafeUrl(currentUrl, options);
    if (!safe.ok) {
      return { ok: false, error: safe.error };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'site-cro-auditor-mcp/1.0 (+https://apify.com)',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        const next = new URL(resp.headers.get('location'), currentUrl).toString();
        currentUrl = next;
        continue;
      }
      const html = await resp.text();
      return {
        ok: true,
        finalUrl: currentUrl,
        status: resp.status,
        headers: resp.headers,
        html,
      };
    } catch (err) {
      return {
        ok: false,
        error: { code: 'FETCH_ERROR', message: err?.message || 'Network request failed.' },
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    error: { code: 'TOO_MANY_REDIRECTS', message: `Exceeded maximum of ${MAX_REDIRECTS} redirects.` },
  };
}

async function checkSingleLink(href, options = {}) {
  let currentUrl = href;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safe = await assertSafeUrl(currentUrl, options);
    if (!safe.ok) {
      return { href, status: 0, error: safe.error.message, broken: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LINK_TIMEOUT_MS);
    try {
      let resp = await fetch(currentUrl, {
        method: 'HEAD',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'site-cro-auditor-mcp/1.0' },
      });
      if (resp.status === 405 || resp.status === 501) {
        resp = await fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'User-Agent': 'site-cro-auditor-mcp/1.0' },
        });
      }
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
        currentUrl = new URL(resp.headers.get('location'), currentUrl).toString();
        continue;
      }
      const broken = resp.status >= 400;
      return { href, status: resp.status, error: broken ? `HTTP ${resp.status}` : null, broken };
    } catch (err) {
      return { href, status: 0, error: err?.name === 'AbortError' ? 'Timeout (5s)' : (err?.message || 'Request failed'), broken: true };
    } finally {
      clearTimeout(timer);
    }
  }
  return { href, status: 0, error: `Exceeded ${MAX_REDIRECTS} redirects`, broken: true };
}

async function checkLinksList(links, options = {}) {
  const capped = links.slice(0, MAX_LINKS_CHECK);
  const results = await Promise.all(capped.map((href) => checkSingleLink(href, options)));
  const broken = results
    .filter((r) => r.broken)
    .map(({ href, status, error }) => ({ href, status, error }));
  return {
    checked: capped.length,
    broken,
  };
}

export function computeCroScore({ httpStatus, meta, security, cro, links, consoleErrors, pageErrors }) {
  let score = 0;
  const p0Blockers = [];
  const recommendations = [];

  // 1. HTTP status (10 pts)
  if (httpStatus >= 200 && httpStatus < 300) {
    score += 10;
  } else {
    p0Blockers.push(`Non-2xx HTTP status (${httpStatus}) blocks crawlers and users.`);
  }

  // 2. Meta title (10 pts)
  if (meta.titleLen >= 30 && meta.titleLen <= 65) {
    score += 10;
  } else if (meta.titleLen > 0) {
    score += 5;
    recommendations.push(`Optimize <title> length to 30-65 chars (currently ${meta.titleLen}).`);
  } else {
    p0Blockers.push('Missing <title> tag.');
  }

  // 3. Meta description (10 pts)
  if (meta.descriptionLen >= 70 && meta.descriptionLen <= 160) {
    score += 10;
  } else if (meta.descriptionLen > 0) {
    score += 5;
    recommendations.push(`Tune meta description to 70-160 chars (currently ${meta.descriptionLen}).`);
  } else {
    recommendations.push('Add a compelling meta description (70-160 chars) to improve search CTR.');
  }

  // 4. H1 presence & uniqueness (10 pts)
  if (meta.h1Count === 1) {
    score += 10;
  } else if (meta.h1Count > 1) {
    score += 5;
    recommendations.push(`Use a single <h1> headline per page (found ${meta.h1Count}).`);
  } else {
    p0Blockers.push('Missing <h1> hero headline.');
  }

  // 5. Canonical + OG image (10 pts)
  if (meta.canonical) score += 5;
  else recommendations.push('Add a <link rel="canonical"> tag to prevent duplicate indexing.');
  if (meta.ogImage) score += 5;
  else recommendations.push('Add an og:image meta tag for rich social previews.');

  // 6. Security headers (25 pts)
  if (security.https) score += 10;
  else p0Blockers.push('Page is not served over HTTPS.');
  if (security.cspPresent) score += 5;
  else recommendations.push('Add a Content-Security-Policy (CSP) response header.');
  if (security.xFrameOptions) score += 5;
  else recommendations.push('Add an X-Frame-Options header (DENY or SAMEORIGIN) to prevent clickjacking.');
  if (security.hsts) score += 5;
  else recommendations.push('Enable Strict-Transport-Security (HSTS) for HTTPS enforcement.');

  // 7. CRO signals (15 pts)
  if (cro.aboveFoldCtaCount >= 1) {
    score += 10;
  } else {
    p0Blockers.push('No clear call-to-action (CTA) button or link detected.');
  }
  if (!cro.horizontalOverflowMobile) {
    score += 5;
  } else {
    p0Blockers.push('Horizontal overflow detected on mobile viewport (390x844).');
  }

  // 8. Link health (10 pts) — subtract up to 10 for broken links
  if (links.broken.length === 0) {
    score += 10;
  } else {
    const penalty = Math.min(10, links.broken.length * 4);
    score += 10 - penalty;
    recommendations.push(`Fix ${links.broken.length} broken link(s) detected on the page.`);
  }

  // 9. Console/page errors penalty (up to -10)
  const errTotal = (consoleErrors?.length || 0) + (pageErrors?.length || 0);
  if (errTotal > 0) {
    score -= Math.min(10, errTotal * 3);
    recommendations.push(`Resolve ${errTotal} runtime console/page error(s).`);
  }

  const bounded = Math.max(0, Math.min(100, Math.round(score)));
  return { score: bounded, p0Blockers, recommendations };
}

async function tryPlaywrightAudit(targetUrl, viewports, timeoutMs, options = {}) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    return null;
  }

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
    const consoleErrors = [];
    const pageErrors = [];
    let finalUrl = targetUrl;
    let httpStatus = 0;
    let headers = new Headers();
    let html = '';
    let horizontalOverflowMobile = false;

    const requested = Array.isArray(viewports) && viewports.length > 0 ? viewports : ['desktop', 'mobile'];
    const firstViewport = VIEWPORT_MAP[requested[0]] || VIEWPORT_MAP.desktop;

    const context = await browser.newContext({ viewport: firstViewport });
    const page = await context.newPage();

    if (!options.allowPrivateHosts) {
      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        const check = await assertSafeUrl(reqUrl, { allowPrivateHosts: false });
        if (!check.ok) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
      });
    }
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });

    const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    finalUrl = page.url();
    httpStatus = response ? response.status() : 0;
    if (response) {
      const rawHeaders = response.headers();
      for (const [k, v] of Object.entries(rawHeaders)) headers.set(k, v);
    }
    html = await page.content();

    if (requested.includes('mobile')) {
      await page.setViewportSize(VIEWPORT_MAP.mobile);
      horizontalOverflowMobile = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
    }

    await context.close();
    return {
      mode: 'playwright',
      finalUrl,
      httpStatus,
      headers,
      html,
      consoleErrors,
      pageErrors,
      horizontalOverflowMobile,
    };
  } catch {
    return null;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

export async function auditUrl(input = {}, options = {}) {
  const {
    url,
    viewports = ['desktop', 'mobile'],
    checkLinks = true,
    timeoutMs: rawTimeout = 20000,
  } = input;

  const {
    allowPrivateHosts = false,
    forceHttpFallback = false,
    charge = null,
  } = options;

  const timeoutMs = Math.max(5000, Math.min(45000, Number(rawTimeout) || 20000));

  const safe = await assertSafeUrl(url, { allowPrivateHosts });
  if (!safe.ok) {
    return { ok: false, url: url || '', error: safe.error };
  }

  const startedAt = Date.now();
  let mode = 'playwright';
  let finalUrl = safe.url;
  let httpStatus = 0;
  let headers = new Headers();
  let html = '';
  let consoleErrors = [];
  let pageErrors = [];
  let horizontalOverflowMobile = false;

  const pwResult = forceHttpFallback ? null : await tryPlaywrightAudit(safe.url, viewports, timeoutMs, { allowPrivateHosts });
  if (pwResult) {
    mode = pwResult.mode;
    finalUrl = pwResult.finalUrl;
    httpStatus = pwResult.httpStatus;
    headers = pwResult.headers;
    html = pwResult.html;
    consoleErrors = pwResult.consoleErrors;
    pageErrors = pwResult.pageErrors;
    horizontalOverflowMobile = pwResult.horizontalOverflowMobile;
  } else {
    mode = 'http_fallback';
    const fetched = await fetchWithSsrfRedirects(safe.url, timeoutMs, { allowPrivateHosts });
    if (!fetched.ok) {
      return { ok: false, url: safe.url, error: fetched.error };
    }
    finalUrl = fetched.finalUrl;
    httpStatus = fetched.status;
    headers = fetched.headers;
    html = fetched.html;
  }

  const loadTimeMs = Date.now() - startedAt;
  const extracted = extractHtmlSignals(html, finalUrl);
  extracted.cro.horizontalOverflowMobile = horizontalOverflowMobile;

  const security = {
    https: finalUrl.startsWith('https://'),
    cspPresent: Boolean(headers.get('content-security-policy')),
    xFrameOptions: Boolean(headers.get('x-frame-options')),
    hsts: Boolean(headers.get('strict-transport-security')),
  };

  const links = checkLinks
    ? await checkLinksList(extracted.extractedLinks, { allowPrivateHosts })
    : { checked: 0, broken: [] };

  const { score, p0Blockers, recommendations } = computeCroScore({
    httpStatus,
    meta: extracted.meta,
    security,
    cro: extracted.cro,
    links,
    consoleErrors,
    pageErrors,
  });

  if (typeof charge === 'function') {
    await charge('audit_page', 1);
  }

  return {
    ok: true,
    mode,
    url: safe.url,
    finalUrl,
    httpStatus,
    loadTimeMs,
    meta: extracted.meta,
    security,
    cro: extracted.cro,
    links,
    consoleErrors,
    pageErrors,
    score,
    p0Blockers,
    recommendations,
  };
}

export async function auditBatch(input = {}, options = {}) {
  const { urls = [], viewports = ['desktop', 'mobile'], checkLinks = true, timeoutMs = 20000 } = input;
  if (!Array.isArray(urls) || urls.length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'urls must be a non-empty array.' } };
  }
  const capped = urls.slice(0, 10);
  const results = [];
  for (const url of capped) {
    results.push(await auditUrl({ url, viewports, checkLinks, timeoutMs }, options));
  }
  const succeeded = results.filter((r) => r.ok).length;
  return {
    ok: true,
    total: capped.length,
    succeeded,
    failed: capped.length - succeeded,
    results,
  };
}
