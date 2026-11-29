import dns from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isBlockedHost,
  isPrivateIPv4,
  maskApiKey,
  MAX_PROXY_BODY_BYTES,
  PROXY_TIMEOUT_MS,
  validateProxyRequest,
} from '../src/lib/proxyGuard';

interface VercelRequest extends IncomingMessage {
  body?: unknown;
}

interface VercelResponse extends ServerResponse {
  status?: (code: number) => VercelResponse;
  json?: (data: unknown) => void;
}

function sendJson(res: VercelResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-GapFunnel-Proxy', 'available');
  res.end(JSON.stringify(data));
}

async function readRawBody(req: VercelRequest): Promise<Buffer> {
  if (req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_PROXY_BODY_BYTES + 1) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Stateless LLM proxy serverless endpoint (PRD 四.3 / AC-09):
 * - POST only, HTTPS only, /chat/completions only
 * - Blocks private / loopback / link-local / cloud metadata IPs (static + DNS resolution guard)
 * - <= 2 MB body, <= 60s timeout, zero API key logging, zero persistence
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if ((req.method || '').toUpperCase() !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed: only POST is accepted' });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    if ((err as Error).message === 'PAYLOAD_TOO_LARGE') {
      sendJson(res, 413, { error: 'Payload Too Large: request body exceeds 2 MB limit' });
      return;
    }
    sendJson(res, 400, { error: 'Failed to read request body' });
    return;
  }

  const check = validateProxyRequest(req.method, rawBody, req.headers['content-length']);
  if (!check.ok || !check.parsed) {
    sendJson(res, check.status || 400, { error: check.error || 'Invalid proxy request' });
    return;
  }

  const { targetUrl, apiKey, payload } = check.parsed;
  const hostname = new URL(targetUrl).hostname;

  // DNS rebinding defense: verify resolved IP is not private/loopback/metadata
  try {
    const lookupRes = await dns.lookup(hostname, { all: true });
    for (const addr of lookupRes) {
      if (isBlockedHost(addr.address) || (addr.family === 4 && isPrivateIPv4(addr.address))) {
        sendJson(res, 400, { error: 'Blocked private or metadata destination IP after DNS resolution' });
        return;
      }
    }
  } catch {
    sendJson(res, 502, { error: 'Unable to resolve upstream host' });
    return;
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });

    const text = await upstream.text();
    res.statusCode = upstream.status;
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
    res.setHeader('X-GapFunnel-Proxy', 'available');
    res.end(text);
  } catch (err) {
    const msg = maskApiKey((err as Error)?.message || 'Upstream request failed', apiKey);
    sendJson(res, 502, { error: `Proxy upstream error: ${msg}` });
  }
}
