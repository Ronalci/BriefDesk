const BLOCK_TAG_NAMES = new Set(['p', 'div', 'br']);

function decodeBasicEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function hasOnlyBlockTags(text) {
  for (const match of text.matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi)) {
    if (!BLOCK_TAG_NAMES.has(match[1].toLowerCase())) return false;
  }
  return true;
}

export function normalizeSourceDisplayText(input) {
  const text = String(input ?? '');
  const trimmed = text.trim();
  if (!/^<(?:p|div)\b[^>]*>/i.test(trimmed) || !/<\/(?:p|div)>\s*$/i.test(trimmed)) return text;
  if (!hasOnlyBlockTags(trimmed)) return text;

  const withLineBreaks = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div)\b[^>]*>/gi, '\n');
  return decodeBasicEntities(withLineBreaks)
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const FEISHU_DOC_ROUTES = [
  { pattern: /^\/wiki(?:\/|$)/i, kind: 'wiki', label: '飞书知识库页面' },
  { pattern: /^\/docx(?:\/|$)/i, kind: 'docx', label: '飞书文档' },
  { pattern: /^\/docs(?:\/|$)/i, kind: 'docs', label: '飞书文档' },
  { pattern: /^\/sheets(?:\/|$)/i, kind: 'sheets', label: '飞书表格' },
  { pattern: /^\/base(?:\/|$)/i, kind: 'base', label: '飞书多维表格' },
  { pattern: /^\/file(?:\/|$)/i, kind: 'file', label: '飞书文件' },
  { pattern: /^\/mindnotes(?:\/|$)/i, kind: 'mindnotes', label: '飞书妙记' },
];

function isFeishuHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'feishu.cn' || host.endsWith('.feishu.cn')
    || host === 'larksuite.com' || host.endsWith('.larksuite.com');
}

export function extractFeishuDocumentLinks(input) {
  const text = String(input ?? '');
  const links = [];
  const seen = new Set();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'，。；：！？、）》】]+/gi)) {
    let candidate = match[0];
    while (/[.,;:!?，。；：！？、）》】]$/.test(candidate)) {
      candidate = candidate.slice(0, -1);
    }
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (!isFeishuHost(parsed.hostname)) continue;
    const route = FEISHU_DOC_ROUTES.find((entry) => entry.pattern.test(parsed.pathname));
    if (!route) continue;
    const url = parsed.href;
    if (seen.has(url)) continue;
    seen.add(url);
    links.push({ url, label: route.label, host: parsed.hostname });
  }
  return links;
}

export function describeFeishuDocumentLink(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl ?? ''));
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !isFeishuHost(parsed.hostname)) return null;
  const route = FEISHU_DOC_ROUTES.find((entry) => entry.pattern.test(parsed.pathname));
  if (!route) return null;
  let token = '';
  try {
    token = decodeURIComponent(parsed.pathname.split('/').filter(Boolean)[1] || '');
  } catch {
    return null;
  }
  return {
    url: parsed.href,
    label: route.label,
    host: parsed.hostname,
    kind: route.kind,
    token: token || null,
  };
}
