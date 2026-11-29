export const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
export const PROXY_TIMEOUT_MS = 60_000; // 60s

export interface ProxyPayload {
  targetUrl: string;
  apiKey?: string;
  payload: unknown;
}

export interface ProxyValidationResult {
  ok: boolean;
  status?: number;
  error?: string;
  parsed?: ProxyPayload;
}

/**
 * Mask API keys so keys never appear in logs, errors, or toasts.
 */
export function maskApiKey(text: string, apiKey?: string): string {
  let out = String(text || '');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('sk-***REDACTED***');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer ***REDACTED***');
  out = out.replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, 'sk-***REDACTED***');
  return out;
}

/**
 * Check whether an IPv4 address string belongs to private, loopback, or link-local/metadata ranges.
 */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  // 0.0.0.0/8 (unspecified)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Check whether a hostname or IP literal is blocked under SSRF protection rules (PRD 四.3).
 */
export function isBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  // Local hostnames
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  // IPv4 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return isPrivateIPv4(host);
  }

  // Obfuscated single-integer / hex / octal IPv4 (e.g., 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host) || /^0[0-7]+(\.[0-7]+){1,3}$/.test(host)) {
    return true;
  }

  // IPv6 loopback / unspecified / unique local fc00::/7 / link-local fe80::/10 / IPv4-mapped
  if (host.includes(':')) {
    const clean = host.split('%')[0]; // strip zone id
    if (clean === '::1' || clean === '::' || clean === '0:0:0:0:0:0:0:1' || clean === '0:0:0:0:0:0:0:0') {
      return true;
    }
    if (/^(fc|fd)[0-9a-f]{0,2}:/i.test(clean)) return true; // fc00::/7
    if (/^fe[89ab][0-9a-f]?:/i.test(clean)) return true; // fe80::/10
    // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
    const v4Mapped = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (v4Mapped) return isPrivateIPv4(v4Mapped[1]);
    const hexMapped = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      const ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIPv4(ip);
    }
  }

  return false;
}

/**
 * Validate target URL strictly: HTTPS only, ends with /chat/completions, no SSRF private/loopback/metadata host.
 */
export function validateTargetUrl(targetUrl: string): { ok: boolean; error?: string; url?: URL } {
  if (!targetUrl || typeof targetUrl !== 'string') {
    return { ok: false, error: 'Missing targetUrl' };
  }
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { ok: false, error: 'Invalid targetUrl format' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS protocol is allowed' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Credentials in URL are not allowed' };
  }

  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, error: 'Blocked private, loopback, or metadata host' };
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/chat/completions')) {
    return { ok: false, error: 'Only /chat/completions endpoint path is permitted' };
  }

  return { ok: true, url: parsed };
}

/**
 * Validate complete incoming proxy request (method, size, JSON body, URL guard).
 */
export function validateProxyRequest(
  method: string | undefined,
  rawBody: string | Buffer,
  contentLengthHeader?: string | number
): ProxyValidationResult {
  if ((method || '').toUpperCase() !== 'POST') {
    return { ok: false, status: 405, error: 'Method Not Allowed: only POST is accepted' };
  }

  const byteLen = typeof rawBody === 'string' ? Buffer.byteLength(rawBody, 'utf8') : rawBody.length;
  const declaredLen = contentLengthHeader ? Number(contentLengthHeader) : 0;
  if (byteLen > MAX_PROXY_BODY_BYTES || declaredLen > MAX_PROXY_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Payload Too Large: request body exceeds 2 MB limit' };
  }

  let body: unknown;
  try {
    const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }

  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }

  const { targetUrl, apiKey, payload } = body as ProxyPayload;
  const urlCheck = validateTargetUrl(targetUrl);
  if (!urlCheck.ok) {
    return { ok: false, status: 400, error: urlCheck.error };
  }

  if (!payload || typeof payload !== 'object') {
    return { ok: false, status: 400, error: 'Missing chat completions payload' };
  }

  return {
    ok: true,
    parsed: {
      targetUrl: urlCheck.url!.toString(),
      apiKey: typeof apiKey === 'string' ? apiKey : '',
      payload,
    },
  };
}
