import dns from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import {
  isBlockedHost,
  isPrivateIPv4,
  maskApiKey,
  MAX_PROXY_BODY_BYTES,
  PROXY_TIMEOUT_MS,
  validateProxyRequest,
} from './src/lib/proxyGuard';

async function handleLocalLlmProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('X-GapFunnel-Proxy', 'available');

  if ((req.method || '').toUpperCase() !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Method Not Allowed: only POST is accepted' }));
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_PROXY_BODY_BYTES + 1) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'Payload Too Large: request body exceeds 2 MB limit' }));
        return;
      }
      chunks.push(buf);
    }
  } catch {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Failed to read request body' }));
    return;
  }

  const rawBody = Buffer.concat(chunks);
  const check = validateProxyRequest(req.method, rawBody, req.headers['content-length']);
  if (!check.ok || !check.parsed) {
    res.statusCode = check.status || 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: check.error || 'Invalid proxy request' }));
    return;
  }

  const { targetUrl, apiKey, payload } = check.parsed;
  const hostname = new URL(targetUrl).hostname;

  try {
    const lookupRes = await dns.lookup(hostname, { all: true });
    for (const addr of lookupRes) {
      if (isBlockedHost(addr.address) || (addr.family === 4 && isPrivateIPv4(addr.address))) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'Blocked private or metadata destination IP' }));
        return;
      }
    }
  } catch {
    res.statusCode = 502;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'Unable to resolve upstream host' }));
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
    res.end(text);
  } catch (err) {
    const msg = maskApiKey((err as Error)?.message || 'Upstream request failed', apiKey);
    res.statusCode = 502;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: `Proxy upstream error: ${msg}` }));
  }
}

function gapfunnelProxyPlugin(): Plugin {
  return {
    name: 'gapfunnel-llm-proxy',
    configureServer(server) {
      server.middlewares.use('/api/llm-proxy', (req, res) => {
        void handleLocalLlmProxy(req, res);
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/llm-proxy', (req, res) => {
        void handleLocalLlmProxy(req, res);
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [gapfunnelProxyPlugin()],
  build: {
    target: 'es2022',
    assetsInlineLimit: 0,
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
});
