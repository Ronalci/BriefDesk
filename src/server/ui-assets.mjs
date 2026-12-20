import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const UI_ROUTES = new Map([
  ['/', { rel: './ui/index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { rel: './ui/index.html', type: 'text/html; charset=utf-8' }],
  ['/ui/styles.css', { rel: './ui/styles.css', type: 'text/css; charset=utf-8' }],
  ['/ui/app.mjs', { rel: './ui/app.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/state.mjs', { rel: './ui/state.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/dom.mjs', { rel: './ui/dom.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/evidence.mjs', { rel: './ui/evidence.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/relationships.mjs', { rel: './ui/relationships.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/sources.mjs', { rel: './ui/sources.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/model-mcp.mjs', { rel: './ui/model-mcp.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/source-display.mjs', { rel: '../shared/source-display.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/ui/reply-action.mjs', { rel: './ui/reply-action.mjs', type: 'application/javascript; charset=utf-8' }],
  ['/favicon.svg', { rel: './ui/assets/paperclip-b-avatar.svg', type: 'image/svg+xml; charset=utf-8' }],
  ['/ui/paperclip-b-mark.svg', { rel: './ui/assets/paperclip-b-mark.svg', type: 'image/svg+xml; charset=utf-8' }],
  ['/ui/paperclip-b-avatar.svg', { rel: './ui/assets/paperclip-b-avatar.svg', type: 'image/svg+xml; charset=utf-8' }],
  ['/ui/jian.svg', { rel: './ui/assets/jian.svg', type: 'image/svg+xml; charset=utf-8' }],
]);

export function registerUiAssetRoutes(app) {
  const assetCache = new Map();

  async function loadCachedAsset(absPath) {
    let cached = assetCache.get(absPath);
    if (cached) return cached;
    const raw = await readFile(absPath);
    const etag = `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
    const compressible = raw.length >= 1024;
    cached = {
      raw,
      etag,
      br: compressible ? brotliCompressSync(raw) : null,
      gzip: compressible ? gzipSync(raw) : null,
    };
    assetCache.set(absPath, cached);
    return cached;
  }

  for (const [routePath, asset] of UI_ROUTES.entries()) {
    const absPath = fileURLToPath(new URL(asset.rel, import.meta.url));
    app.get(routePath, async (request, reply) => {
      const entry = await loadCachedAsset(absPath);
      reply
        .header('Content-Type', asset.type)
        .header('ETag', entry.etag)
        .header('Vary', 'Accept-Encoding')
        .header('Cache-Control', 'public, max-age=0, must-revalidate');

      if (request.headers['if-none-match'] === entry.etag) {
        return reply.code(304).send();
      }

      const acceptEncoding = String(request.headers['accept-encoding'] || '');
      if (entry.br && /\bbr\b/i.test(acceptEncoding)) {
        return reply.code(200).header('Content-Encoding', 'br').send(entry.br);
      }
      if (entry.gzip && /\bgzip\b/i.test(acceptEncoding)) {
        return reply.code(200).header('Content-Encoding', 'gzip').send(entry.gzip);
      }
      return reply.code(200).send(entry.raw);
    });
  }
}
