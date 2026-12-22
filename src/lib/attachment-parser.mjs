/**
 * Zero-dependency Attachment Plain-Text Extractor + Head/Tail Truncation.
 *
 * Extracts verbatim text from TXT, MD, CSV, HTML/HTM, JSON, PDF, and plain-text-sniffed
 * attachments so text-only models (e.g. DeepSeek) can cite email/IM attachments directly,
 * while honestly rejecting encrypted/scanned PDFs and binary files into coverage gaps.
 */

import { inflateRawSync, inflateSync } from 'node:zlib';

export const DEFAULT_MAX_ATTACHMENT_TEXT_BYTES = 50 * 1024; // ~50 KB (MuseBot-proven budget)
export const DEFAULT_MAX_ATTACHMENT_INPUT_BYTES = 10 * 1024 * 1024; // 10 MB hard cap

const KNOWN_TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'tsv',
  'html',
  'htm',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'xml',
  'log',
  'diff',
  'patch',
  'ini',
  'cfg',
  'conf',
  'sql',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cpp',
  'sh',
  'bash',
  'zsh',
  'bat',
  'env',
  'toml',
  'ics',
  'vcf',
]);

const KNOWN_BINARY_EXTENSIONS = new Set([
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'bz2',
  'xz',
  'exe',
  'dll',
  'so',
  'dylib',
  'dmg',
  'pkg',
  'msi',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'heic',
  'tiff',
  'mp3',
  'wav',
  'ogg',
  'opus',
  'aac',
  'm4a',
  'flac',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'webm',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'sqlite',
  'db',
]);

const TEXT_MIME_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/markdown',
  'text/html',
  'text/xml',
  'text/calendar',
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/x-yaml',
  'application/yaml',
]);

function getExtension(filename) {
  const clean = String(filename || '').trim().toLowerCase();
  const base = clean.split(/[\\/]/).pop() || '';
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1);
}

function hasBinaryMagic(buf) {
  if (!buf || buf.length < 4) return false;
  // ZIP / DOCX / XLSX / PPTX (PK\x03\x04)
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) return true;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // GZIP
  if (buf[0] === 0x1f && buf[1] === 0x8b) return true;
  // ELF
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  // OLE2 legacy Office (.doc/.xls/.ppt)
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return true;
  // PE/EXE (MZ)
  if (buf[0] === 0x4d && buf[1] === 0x5a && buf.length > 64) {
    // Only treat as EXE if NUL bytes exist in header
    if (buf.subarray(0, 64).includes(0x00)) return true;
  }
  return false;
}

export function isLikelyPlainTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (hasBinaryMagic(buf)) return false;

  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let controlCount = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i];
    if (b === 0x00) return false; // NUL byte -> binary
    // Allow TAB (9), LF (10), CR (13), FF (12), ESC (27)
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      controlCount += 1;
    }
  }
  return controlCount / sample.length <= 0.05;
}

function sliceUtf8ByBytesFromStart(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = text.slice(0, lo);
  // Avoid dangling high surrogate
  if (cut.length > 0 && cut.charCodeAt(cut.length - 1) >= 0xd800 && cut.charCodeAt(cut.length - 1) <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

function sliceUtf8ByBytesFromEnd(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let cut = text.slice(lo);
  // Avoid dangling low surrogate
  if (cut.length > 0 && cut.charCodeAt(0) >= 0xdc00 && cut.charCodeAt(0) <= 0xdfff) {
    cut = cut.slice(1);
  }
  return cut;
}

/**
 * Truncate long extracted text preserving BOTH head (60%) and tail (40%),
 * so contract headers/summaries AND closing totals/deadlines/signatures survive.
 */
export function truncateHeadTail(input, maxBytes = DEFAULT_MAX_ATTACHMENT_TEXT_BYTES) {
  const text = String(input || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const originalBytes = Buffer.byteLength(text, 'utf8');
  const budget = Math.max(256, Math.trunc(Number(maxBytes) || DEFAULT_MAX_ATTACHMENT_TEXT_BYTES));

  if (originalBytes <= budget) {
    return {
      text,
      truncated: false,
      originalBytes,
      keptBytes: originalBytes,
    };
  }

  const omittedApproxKb = Math.max(1, Math.round((originalBytes - budget) / 1024));
  const marker = `\n\n[... 附件原文过长，已保留头尾，中间省略约 ${omittedApproxKb} KB ...]\n\n`;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const usableBytes = Math.max(128, budget - markerBytes);
  const headBudget = Math.floor(usableBytes * 0.6);
  const tailBudget = usableBytes - headBudget;

  const head = sliceUtf8ByBytesFromStart(text, headBudget).trimEnd();
  const tail = sliceUtf8ByBytesFromEnd(text, tailBudget).trimStart();
  const combined = `${head}${marker}${tail}`;

  return {
    text: combined,
    truncated: true,
    originalBytes,
    keptBytes: Buffer.byteLength(combined, 'utf8'),
  };
}

export function extractHtmlPlainText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article|header|footer|table)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function unescapePdfLiteral(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const next = raw[i];
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i += 1;
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') {
        oct += raw[i + 1];
        i += 1;
        if (raw[i + 1] >= '0' && raw[i + 1] <= '7') {
          oct += raw[i + 1];
          i += 1;
        }
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hexRaw, cmap = null) {
  const hex = String(hexRaw || '').replace(/\s+/g, '');
  if (!hex) return '';
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex;

  if (cmap && cmap.size > 0) {
    let mapped = '';
    let matchedAny = false;
    const step = padded.length % 4 === 0 ? 4 : 2;
    for (let i = 0; i < padded.length; i += step) {
      const code = padded.slice(i, i + step).toUpperCase();
      if (cmap.has(code)) {
        mapped += cmap.get(code);
        matchedAny = true;
      } else if (step === 4 && cmap.has(code.slice(0, 2)) && cmap.has(code.slice(2, 4))) {
        mapped += cmap.get(code.slice(0, 2)) + cmap.get(code.slice(2, 4));
        matchedAny = true;
      }
    }
    if (matchedAny) return mapped;
  }

  const bytes = Buffer.from(padded, 'hex');
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let str = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      str += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return str;
  }
  // UTF-16BE without BOM (common for CJK PDFs where even length & high bytes appear)
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    let hasZeroHigh = false;
    let hasCjk = false;
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const cp = (bytes[i] << 8) | bytes[i + 1];
      if (bytes[i] === 0x00 && bytes[i + 1] >= 0x20 && bytes[i + 1] <= 0x7e) hasZeroHigh = true;
      if (cp >= 0x4e00 && cp <= 0x9fff) hasCjk = true;
    }
    if (hasZeroHigh || hasCjk) {
      let str = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) {
        const cp = (bytes[i] << 8) | bytes[i + 1];
        if (cp >= 0x20 || cp === 0x0a || cp === 0x0d || cp === 0x09) {
          str += String.fromCharCode(cp);
        }
      }
      return str;
    }
  }
  return bytes.toString('latin1');
}

function parseToUnicodeCMap(streamText, cmap) {
  if (!streamText.includes('beginbfchar') && !streamText.includes('beginbfrange')) return;

  for (const match of streamText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of match[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = pair[1].toUpperCase();
      const dst = decodePdfHexString(pair[2]);
      if (dst) cmap.set(src, dst);
    }
  }

  for (const match of streamText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const triple of match[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const start = parseInt(triple[1], 16);
      const end = parseInt(triple[2], 16);
      let dstVal = parseInt(triple[3], 16);
      const width = triple[1].length;
      const limit = Math.min(end, start + 512);
      for (let code = start; code <= limit; code += 1, dstVal += 1) {
        cmap.set(code.toString(16).toUpperCase().padStart(width, '0'), String.fromCodePoint(dstVal));
      }
    }
  }
}

function extractTextFromPdfContentStream(content, cmap) {
  const lines = [];
  for (const blockMatch of content.matchAll(/BT([\s\S]*?)ET/g)) {
    const block = blockMatch[1];
    let currentLine = '';

    // Tokenize literal strings (...), hex strings <...>, arrays [...], and operators
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === '(') {
        let depth = 1;
        let raw = '';
        i += 1;
        while (i < block.length && depth > 0) {
          const c = block[i];
          if (c === '\\' && i + 1 < block.length) {
            raw += c + block[i + 1];
            i += 2;
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          raw += c;
          i += 1;
        }
        currentLine += unescapePdfLiteral(raw);
        continue;
      }

      if (ch === '<' && block[i + 1] !== '<') {
        const endIdx = block.indexOf('>', i + 1);
        if (endIdx !== -1) {
          const hex = block.slice(i + 1, endIdx);
          currentLine += decodePdfHexString(hex, cmap);
          i = endIdx + 1;
          continue;
        }
      }

      if (ch === 'T' && (block[i + 1] === '*' || block[i + 1] === 'd' || block[i + 1] === 'D')) {
        if (currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        i += 2;
        continue;
      }

      if (ch === '\'' || ch === '"') {
        if (currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        i += 1;
        continue;
      }

      i += 1;
    }

    if (currentLine.trim()) {
      lines.push(currentLine.trim());
    }
  }

  return lines.join('\n').trim();
}

/**
 * Pure-JS zero-dependency PDF text extractor (supports uncompressed & FlateDecode streams,
 * literal strings, UTF-16BE hex strings, and ToUnicode CMaps).
 * Returns `{ ok: false, reason }` for encrypted or scanned image-only PDFs so callers
 * can honestly report coverage gaps.
 */
export function extractPdfPlainText(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    return { ok: false, reason: 'invalid_pdf_buffer' };
  }
  const headerStr = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  if (!headerStr.includes('%PDF-')) {
    return { ok: false, reason: 'invalid_pdf_header' };
  }

  const latin = buf.toString('latin1');
  if (/\/Encrypt\b/.test(latin)) {
    return { ok: false, reason: 'pdf_encrypted_not_auto_parsed' };
  }

  const decodedStreams = [];
  const cmap = new Map();
  let searchFrom = 0;
  let streamCount = 0;

  while (searchFrom < buf.length && streamCount < 500) {
    const streamIdx = buf.indexOf('stream', searchFrom, 'latin1');
    if (streamIdx === -1) break;
    streamCount += 1;

    // Inspect preceding dictionary header (up to 512 bytes back)
    const dictStart = Math.max(0, streamIdx - 512);
    const dictSlice = buf.subarray(dictStart, streamIdx).toString('latin1');
    const isFlate = /\/FlateDecode\b/.test(dictSlice);

    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    const endStreamIdx = buf.indexOf('endstream', dataStart, 'latin1');
    if (endStreamIdx === -1) break;

    let rawStream = buf.subarray(dataStart, endStreamIdx);
    // Trim trailing CR/LF before endstream
    while (rawStream.length > 0 && (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)) {
      rawStream = rawStream.subarray(0, rawStream.length - 1);
    }

    searchFrom = endStreamIdx + 9;

    let decodedBuf = rawStream;
    if (isFlate) {
      try {
        decodedBuf = inflateSync(rawStream);
      } catch {
        try {
          decodedBuf = inflateRawSync(rawStream);
        } catch {
          continue;
        }
      }
    }

    const decodedStr = decodedBuf.toString('latin1');
    parseToUnicodeCMap(decodedStr, cmap);
    if (decodedStr.includes('BT') && decodedStr.includes('ET')) {
      decodedStreams.push(decodedStr);
    }
  }

  const extractedParts = [];
  for (const streamStr of decodedStreams) {
    const part = extractTextFromPdfContentStream(streamStr, cmap);
    if (part) extractedParts.push(part);
  }

  const combined = extractedParts
    .join('\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!combined) {
    return { ok: false, reason: 'pdf_no_extractable_text_or_scanned' };
  }

  return { ok: true, text: combined };
}

/**
 * Unified attachment text extractor for email & IM collectors.
 */
export function extractAttachmentText({
  buffer,
  filename = '',
  contentType = '',
  decodeText = null,
  maxTextBytes = DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
  maxInputBytes = DEFAULT_MAX_ATTACHMENT_INPUT_BYTES,
} = {}) {
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : buffer instanceof Uint8Array
      ? Buffer.from(buffer)
      : typeof buffer === 'string'
        ? Buffer.from(buffer, 'utf8')
        : null;

  if (!buf || buf.length === 0) {
    return { ok: false, reason: 'empty_attachment', sizeBytes: 0 };
  }

  if (buf.length > maxInputBytes) {
    return { ok: false, reason: 'attachment_too_large', sizeBytes: buf.length };
  }

  const ext = getExtension(filename);
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();

  const isPdf = mime === 'application/pdf' || ext === 'pdf';
  if (isPdf) {
    const pdfRes = extractPdfPlainText(buf);
    if (!pdfRes.ok) {
      return { ok: false, reason: pdfRes.reason, format: 'pdf', sizeBytes: buf.length };
    }
    const truncated = truncateHeadTail(pdfRes.text, maxTextBytes);
    return {
      ok: true,
      format: 'pdf',
      sizeBytes: buf.length,
      ...truncated,
    };
  }

  if (KNOWN_BINARY_EXTENSIONS.has(ext) && !mime.startsWith('text/')) {
    return { ok: false, reason: 'binary_attachment_not_auto_parsed', format: ext || mime || 'binary', sizeBytes: buf.length };
  }

  const isHtml = mime === 'text/html' || ext === 'html' || ext === 'htm';
  const isCsv = mime === 'text/csv' || ext === 'csv' || ext === 'tsv';
  const isDeclaredText =
    isHtml ||
    isCsv ||
    TEXT_MIME_TYPES.has(mime) ||
    mime.startsWith('text/') ||
    KNOWN_TEXT_EXTENSIONS.has(ext);

  if (!isDeclaredText && !isLikelyPlainTextBuffer(buf)) {
    return { ok: false, reason: 'binary_attachment_not_auto_parsed', format: ext || mime || 'binary', sizeBytes: buf.length };
  }

  // Even for declared text MIME types, guard against mislabeled binary blobs
  if (!isLikelyPlainTextBuffer(buf)) {
    return { ok: false, reason: 'binary_attachment_not_auto_parsed', format: ext || mime || 'binary', sizeBytes: buf.length };
  }

  const rawText = typeof decodeText === 'function' ? String(decodeText(buf) || '') : buf.toString('utf8');
  const cleaned = isHtml ? extractHtmlPlainText(rawText) : rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!cleaned) {
    return { ok: false, reason: 'empty_attachment_text', format: isHtml ? 'html' : isCsv ? 'csv' : ext || 'text', sizeBytes: buf.length };
  }

  const truncated = truncateHeadTail(cleaned, maxTextBytes);
  return {
    ok: true,
    format: isHtml ? 'html' : isCsv ? 'csv' : ext || 'text',
    sizeBytes: buf.length,
    ...truncated,
  };
}

export function isCandidateParseableAttachment(filename = '', contentType = '') {
  const ext = getExtension(filename);
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'application/pdf' || ext === 'pdf') return true;
  if (TEXT_MIME_TYPES.has(mime) || mime.startsWith('text/')) return true;
  if (KNOWN_TEXT_EXTENSIONS.has(ext)) return true;
  if (KNOWN_BINARY_EXTENSIONS.has(ext)) return false;
  if (mime === '' || mime === 'application/octet-stream') return true; // allow content sniffing
  return false;
}
