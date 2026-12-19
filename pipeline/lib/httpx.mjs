// HTTP helpers with automatic fallback through the r.jina.ai reader proxy
// for hosts that block datacenter IPs (Socrata portals).

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function stripJina(text) {
  const i = text.indexOf('Markdown Content:');
  return i >= 0 ? text.slice(i + 'Markdown Content:'.length).trim() : text;
}

export function looksBlocked(status, body) {
  if (status === 403) return true;
  if (status === 429) return true;
  const b = typeof body === 'string' ? body.slice(0, 500) : '';
  return /Just a moment|challenge-platform|<center><h1>403/.test(b);
}

// Direct fetch with retries on transient network errors.
// Returns {ok, status, text}
export async function directFetch(url, timeoutMs = 120000, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'ratmap-311/1.0 (+open data research)' },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      });
      const text = await r.text();
      return { ok: r.ok, status: r.status, text };
    } catch (e) {
      lastErr = e;
      await sleep(3000 * (i + 1));
    }
  }
  throw lastErr;
}

// Fetch via r.jina.ai reader proxy with retries and Cloudflare backoff.
// 422 responses are transient jina-side navigation timeouts — retry them.
// Returns {ok, status, text, jina:true}
export async function jinaFetch(url, { tries = 10 } = {}) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch('https://r.jina.ai/' + url, {
        headers: { Accept: 'text/plain' },
        signal: AbortSignal.timeout(90000),
      });
      const text = await r.text();
      if (/Just a moment|challenge-platform/.test(text.slice(0, 2000))) {
        lastErr = new Error('jina-cloudflare-challenge');
        await sleep(15000 * (i + 1));
        continue;
      }
      if (r.status >= 500 || r.status === 429 || r.status === 422) {
        lastErr = new Error('jina-http-' + r.status);
        await sleep(5000 + 4000 * (i + 1) + Math.random() * 3000);
        continue;
      }
      // Target returned an error code via proxy
      const m = text.match(/Target URL returned error (\d+)/);
      if (m) {
        const code = Number(m[1]);
        if (code === 429 || code >= 500) { lastErr = new Error('target-' + code); await sleep(10000 * (i + 1)); continue; }
        return { ok: false, status: code, text: stripJina(text), jina: true };
      }
      return { ok: r.ok, status: r.status, text: stripJina(text), jina: true };
    } catch (e) {
      lastErr = e;
      await sleep(6000 + 4000 * (i + 1));
    }
  }
  throw lastErr || new Error('jina fetch failed');
}
