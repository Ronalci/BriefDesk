import { AuthenticationFailure, ImapFlow } from 'imapflow';
import iconv from 'iconv-lite';
import libbase64 from 'libbase64';
import libmime from 'libmime';
import libqp from 'libqp';
import { writeRawBlob } from '../db/vault.mjs';
import { normalizeNativeId } from '../db/store.mjs';
import {
  DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
  extractAttachmentText,
  isCandidateParseableAttachment,
} from '../lib/attachment-parser.mjs';

export const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'yeah.net',
  'sina.com',
  'sohu.com',
  'aliyun.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
]);

export const TEXT_ATTACHMENT_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'text/tab-separated-values',
]);

function findHeaderBodySplit(buf) {
  const crlfIdx = buf.indexOf('\r\n\r\n');
  const lfIdx = buf.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerBuf: buf.subarray(0, crlfIdx), bodyBuf: buf.subarray(crlfIdx + 4) };
  }
  if (lfIdx !== -1) {
    return { headerBuf: buf.subarray(0, lfIdx), bodyBuf: buf.subarray(lfIdx + 2) };
  }
  return { headerBuf: buf, bodyBuf: Buffer.alloc(0) };
}

export function normalizeMessageId(raw) {
  const str = String(raw || '').trim();
  if (!str) return { raw: null, key: null };
  const bracketed = str.match(/<([^>\s]+)>/);
  const core = (bracketed ? bracketed[1] : str.replace(/^[<\s]+|[>\s]+$/g, '')).trim();
  if (!core) return { raw: null, key: null };
  return {
    raw: `<${core}>`,
    key: core.toLowerCase(),
  };
}

export function parseReferencesHeader(values) {
  const list = Array.isArray(values) ? values : [values];
  const seen = new Set();
  const out = [];
  for (const val of list) {
    if (!val) continue;
    const str = String(val);
    const bracketMatches = [...str.matchAll(/<([^>\s]+)>/g)].map((m) => m[1]);
    const tokens = bracketMatches.length ? bracketMatches : str.split(/\s+/);
    for (const tok of tokens) {
      const { raw } = normalizeMessageId(tok);
      if (raw && !seen.has(raw.toLowerCase())) {
        seen.add(raw.toLowerCase());
        out.push(raw);
      }
    }
  }
  return out;
}

export function parseAddressList(headerValues) {
  const items = Array.isArray(headerValues) ? headerValues : headerValues ? [headerValues] : [];
  const joined = items.filter(Boolean).join(', ');
  if (!joined.trim()) return [];

  // Split by comma outside double quotes or angle brackets
  const segments = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  let escaped = false;
  for (const ch of joined) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === '>') {
      inAngle = false;
      current += ch;
      continue;
    }
    if (!inQuotes && !inAngle && ch === ',') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());

  const addresses = [];
  for (const seg of segments) {
    const angleMatch = seg.match(/^(.*)<([^>]+)>\s*$/s);
    if (angleMatch) {
      const rawName = angleMatch[1].trim().replace(/^"(.*)"$/, '$1');
      const name = rawName ? libmime.decodeWords(rawName).trim() : '';
      const address = angleMatch[2].trim();
      if (address) addresses.push({ name, address });
    } else {
      const bare = seg.replace(/^"(.*)"$/, '$1').trim();
      const emailMatch = bare.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (emailMatch) {
        addresses.push({ name: '', address: emailMatch[0] });
      }
    }
  }
  return addresses;
}

function decodeTransferBody(bodyBuf, transferEncoding) {
  const enc = String(transferEncoding || '').trim().toLowerCase();
  if (enc === 'base64') {
    return libbase64.decode(bodyBuf.toString('ascii'));
  }
  if (enc === 'quoted-printable') {
    return libqp.decode(bodyBuf.toString('latin1'));
  }
  return bodyBuf;
}

function decodeTextBuffer(buf, charset) {
  const canonical = libmime.normalizeCharset(charset || 'UTF-8');
  if (iconv.encodingExists(canonical)) {
    return iconv.decode(buf, canonical);
  }
  return buf.toString('utf8');
}

export function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitMultipartBody(bodyBuf, boundary) {
  const text = bodyBuf.toString('latin1');
  const marker = `--${boundary}`;
  const rawParts = text.split(marker);
  const parts = [];
  // Skip preamble (index 0) and stop at closing boundary '--'
  for (let i = 1; i < rawParts.length; i += 1) {
    let segment = rawParts[i];
    if (segment.startsWith('--')) break;
    if (segment.startsWith('\r\n')) segment = segment.slice(2);
    else if (segment.startsWith('\n')) segment = segment.slice(1);
    if (segment.endsWith('\r\n')) segment = segment.slice(0, -2);
    else if (segment.endsWith('\n')) segment = segment.slice(0, -1);
    if (segment.length > 0) {
      parts.push(Buffer.from(segment, 'latin1'));
    }
  }
  return parts;
}

export function parseRawEmail(rawSource, envelopeFallback = null) {
  const rawBuf = Buffer.isBuffer(rawSource) ? rawSource : Buffer.from(String(rawSource || ''), 'utf8');
  const { headerBuf } = findHeaderBodySplit(rawBuf);
  const rootHeaders = libmime.decodeHeaders(headerBuf.toString('utf8'));

  const firstHeader = (key) => {
    const vals = rootHeaders[key];
    return Array.isArray(vals) && vals.length ? vals[0] : '';
  };

  const subjectRaw = firstHeader('subject') || envelopeFallback?.subject || '';
  const subject = subjectRaw ? libmime.decodeWords(subjectRaw).trim() : '';

  const msgIdParsed = normalizeMessageId(firstHeader('message-id') || envelopeFallback?.messageId);
  const inReplyToParsed = normalizeMessageId(firstHeader('in-reply-to') || envelopeFallback?.inReplyTo);
  const references = parseReferencesHeader(rootHeaders.references || []);

  const from = parseAddressList(rootHeaders.from).length
    ? parseAddressList(rootHeaders.from)
    : (envelopeFallback?.from || []).map((a) => ({
        name: a.name ? libmime.decodeWords(a.name).trim() : '',
        address: a.address || '',
      })).filter((a) => a.address);

  const sender = parseAddressList(rootHeaders.sender).length
    ? parseAddressList(rootHeaders.sender)
    : (envelopeFallback?.sender || []).map((a) => ({
        name: a.name ? libmime.decodeWords(a.name).trim() : '',
        address: a.address || '',
      })).filter((a) => a.address);

  const replyTo = parseAddressList(rootHeaders['reply-to']).length
    ? parseAddressList(rootHeaders['reply-to'])
    : (envelopeFallback?.replyTo || []).filter((a) => a.address);

  const to = parseAddressList(rootHeaders.to).length
    ? parseAddressList(rootHeaders.to)
    : (envelopeFallback?.to || []).filter((a) => a.address);

  const cc = parseAddressList(rootHeaders.cc).length
    ? parseAddressList(rootHeaders.cc)
    : (envelopeFallback?.cc || []).filter((a) => a.address);

  const dateHeader = firstHeader('date') || envelopeFallback?.date || null;
  const parsedDateMs = dateHeader ? Date.parse(dateHeader) : NaN;
  const dateIso = Number.isFinite(parsedDateMs) ? new Date(parsedDateMs).toISOString() : null;

  const textPlainParts = [];
  const htmlFallbackParts = [];
  const parsedTextAttachments = [];
  const attachments = [];

  function walkEntity(entityBuf, partId = '1') {
    const { headerBuf: entHdrBuf, bodyBuf: entBodyBuf } = findHeaderBodySplit(entityBuf);
    const hdrs = libmime.decodeHeaders(entHdrBuf.toString('utf8'));
    const ctRaw = hdrs['content-type']?.[0] || 'text/plain; charset=utf-8';
    const ct = libmime.parseHeaderValue(ctRaw);
    const mimeType = String(ct.value || 'text/plain').toLowerCase();
    const cdRaw = hdrs['content-disposition']?.[0] || '';
    const cd = cdRaw ? libmime.parseHeaderValue(cdRaw) : { value: '', params: {} };
    const disposition = String(cd.value || '').toLowerCase();
    const cte = hdrs['content-transfer-encoding']?.[0] || '';

    if (mimeType.startsWith('multipart/') && ct.params?.boundary) {
      const children = splitMultipartBody(entBodyBuf, ct.params.boundary);
      children.forEach((childBuf, idx) => {
        walkEntity(childBuf, partId ? `${partId}.${idx + 1}` : String(idx + 1));
      });
      return;
    }

    const rawFilename = cd.params?.filename || ct.params?.name || '';
    const filename = rawFilename ? libmime.decodeWords(rawFilename).trim() : '';

    const isInlineText =
      (mimeType === 'text/plain' || mimeType === 'text/html') &&
      disposition !== 'attachment' &&
      !filename;

    // Avoid decoding multi-MB non-parseable binary attachments only to measure byte length and discard
    const candidateParseable = isCandidateParseableAttachment(filename, mimeType);
    const maxDecodeBytes = candidateParseable ? 5 * 1024 * 1024 : 512 * 1024;
    const isLargeBinary = !isInlineText && entBodyBuf.length > maxDecodeBytes;
    if (isLargeBinary) {
      const normalizedCte = String(cte || '').trim().toLowerCase();
      const approxBytes =
        normalizedCte === 'base64'
          ? Math.floor((entBodyBuf.length * 3) / 4)
          : entBodyBuf.length;
      attachments.push({
        filename: filename || `attachment-${partId}`,
        contentType: mimeType,
        sizeBytes: approxBytes,
        disposition: disposition || 'attachment',
        partId,
        parsed: false,
        status: 'unparsed',
        reason: 'complex_or_binary_attachment_not_auto_parsed',
      });
      return;
    }

    const decodedBuf = decodeTransferBody(entBodyBuf, cte);

    if (isInlineText) {
      let decoded = decodeTextBuffer(decodedBuf, ct.params?.charset);
      if (mimeType === 'text/plain') {
        if (String(ct.params?.format || '').toLowerCase() === 'flowed') {
          decoded = libmime.decodeFlowed(decoded, String(ct.params?.delsp || '').toLowerCase() === 'yes');
        }
        const cleaned = decoded.replace(/\r\n/g, '\n').trim();
        if (cleaned) textPlainParts.push(cleaned);
      } else {
        const cleaned = htmlToPlainText(decoded);
        if (cleaned) htmlFallbackParts.push(cleaned);
      }
      return;
    }

    // Unified attachment text extraction (TXT/MD/CSV/HTML/JSON/PDF + sniffed plain text) with head/tail truncation
    const attName = filename || `attachment-${partId}`;
    const extracted = extractAttachmentText({
      buffer: decodedBuf,
      filename: attName,
      contentType: mimeType,
      decodeText: (buf) => decodeTextBuffer(buf, ct.params?.charset),
      maxTextBytes: DEFAULT_MAX_ATTACHMENT_TEXT_BYTES,
    });
    if (extracted.ok) {
      attachments.push({
        filename: attName,
        contentType: mimeType,
        format: extracted.format,
        sizeBytes: decodedBuf.length,
        disposition: disposition || 'attachment',
        partId,
        parsed: true,
        status: 'parsed',
        truncated: extracted.truncated,
        originalTextBytes: extracted.originalBytes,
      });
      if (extracted.text) {
        const label = extracted.truncated ? `附件原文(${extracted.format}·保留头尾)` : `附件原文(${extracted.format})`;
        parsedTextAttachments.push(`[${label}: ${attName}]\n${extracted.text}`);
      }
      return;
    }

    // Complex, scanned/encrypted PDF, or binary attachment -> explicitly mark unparsed
    attachments.push({
      filename: attName,
      contentType: mimeType,
      sizeBytes: decodedBuf.length,
      disposition: disposition || 'attachment',
      partId,
      parsed: false,
      status: 'unparsed',
      reason: extracted.reason || 'complex_or_binary_attachment_not_auto_parsed',
    });
  }

  walkEntity(rawBuf, '1');

  const unparsedAttachments = attachments.filter((a) => !a.parsed);
  const coverageGaps = unparsedAttachments.map(
    (a) => `未解析附件: ${a.filename} (${a.contentType}, ${a.sizeBytes} bytes)`,
  );

  const mainBody = textPlainParts.length
    ? textPlainParts.join('\n\n')
    : htmlFallbackParts.join('\n\n');
  const textParts = [mainBody, ...parsedTextAttachments].filter(Boolean);
  let text = textParts.join('\n\n').trim();
  if (!text) {
    text = unparsedAttachments.length
      ? `[邮件无纯文本正文，含未解析附件: ${unparsedAttachments.map((a) => a.filename).join(', ')}]`
      : subject
        ? `[主题] ${subject}`
        : '[空邮件正文]';
  }

  return {
    subject,
    messageId: msgIdParsed.raw,
    messageIdKey: msgIdParsed.key,
    inReplyTo: inReplyToParsed.raw,
    inReplyToKey: inReplyToParsed.key,
    references,
    dateIso,
    from,
    sender,
    replyTo,
    to,
    cc,
    text,
    attachments,
    unparsedAttachments,
    hasUnparsedAttachments: unparsedAttachments.length > 0,
    coverageGaps,
  };
}

export function buildEmailIdentityObj(addr, { source = 'email_header', extraAttrs = [] } = {}) {
  const normEmail = normalizeNativeId('email', addr.address);
  const domain = normEmail.split('@')[1] || '';
  const attrs = [
    { type: 'email', rawValue: addr.address, normValue: normEmail, authority: 'observed', source },
  ];
  if (addr.name) {
    attrs.push({ type: 'name', rawValue: addr.name, authority: 'observed', source });
  }
  if (domain && !PUBLIC_EMAIL_DOMAINS.has(domain)) {
    attrs.push({ type: 'domain', rawValue: domain, authority: 'observed', source });
  }
  attrs.push(...extraAttrs);

  return {
    channel: 'email',
    nativeId: normEmail,
    displayName: addr.name || normEmail,
    senderType: 'user',
    attrs,
  };
}

function normalizeFolderConfig(folder) {
  if (typeof folder === 'string') {
    return { path: folder, projectId: null, projectName: null, allowedScope: 'default' };
  }
  return {
    path: folder.path,
    projectId: folder.projectId || null,
    projectName: folder.projectName || null,
    allowedScope: folder.allowedScope || 'default',
  };
}

function isAuthError(error) {
  if (!error) return false;
  if (error instanceof AuthenticationFailure) return true;
  if (error.authenticationFailed) return true;
  const msg = String(error.responseText || error.message || '');
  return /AUTHENTICATIONFAILED|Invalid credentials|auth.*fail/i.test(msg);
}

export function createImapCollector({
  store,
  connectionConfig,
  clientFactory = null,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('store is required');
  if (!connectionConfig?.id) throw new Error('connectionConfig.id is required');

  const connectionId = connectionConfig.id;
  const displayName = connectionConfig.displayName || connectionId;
  const tenantKey = connectionConfig.tenantKey || '';
  const lookbackDays = connectionConfig.lookbackDays ?? 30;
  const batchSize = connectionConfig.batchSize ?? 50;
  const folders = (connectionConfig.folders || ['INBOX']).map(normalizeFolderConfig);

  const connectionObj = {
    id: connectionId,
    channel: 'email',
    tenantKey,
    displayName,
    scope: {
      folders: folders.map((f) => f.path),
      lookbackDays,
    },
  };

  function createClient() {
    if (typeof clientFactory === 'function') {
      return clientFactory(connectionConfig.imap || {});
    }
    return new ImapFlow({
      disableAutoIdle: true,
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      ...(connectionConfig.imap || {}),
    });
  }

  async function syncFolder(folderInput, { client: externalClient = null, nowMs = now() } = {}) {
    const folderCfg = normalizeFolderConfig(folderInput);
    const ownClient = !externalClient;
    const client = externalClient || createClient();
    const prevCursor = store.getSyncCursor(connectionId, folderCfg.path);
    const prevState = prevCursor?.parsedValue || null;

    let lock = null;
    let committedLastUid = Number(prevState?.lastUid || 0);
    let committedUidValidity = prevState?.uidValidity || null;
    let committedCount = 0;

    try {
      if (ownClient) {
        await client.connect();
      }

      // Strictly open mailbox read-only using EXAMINE (never SELECT)
      lock = await client.getMailboxLock(folderCfg.path, { readOnly: true });
      const mailbox = client.mailbox;
      if (!mailbox || mailbox.readOnly === false) {
        throw new Error(`IMAP 邮箱 ${folderCfg.path} 未以只读 EXAMINE 模式打开`);
      }

      const currentUidValidity = String(mailbox.uidValidity ?? '');
      const uidValidityChanged = Boolean(
        prevState?.uidValidity && currentUidValidity && prevState.uidValidity !== currentUidValidity,
      );

      if (uidValidityChanged) {
        committedLastUid = 0;
      }
      committedUidValidity = currentUidValidity;

      const lookbackSince = lookbackDays != null ? new Date(nowMs - lookbackDays * 86_400_000) : null;
      let targetUids;
      if (!prevState || uidValidityChanged || committedLastUid <= 0) {
        const searchQuery = lookbackSince ? { since: lookbackSince } : { all: true };
        const matched = await client.search(searchQuery, { uid: true });
        if (matched === false) {
          throw new Error(`IMAP SEARCH 被服务器拒绝 (${folderCfg.path})`);
        }
        targetUids = (Array.isArray(matched) ? matched : [])
          .filter((u) => Number.isInteger(u) && u > 0)
          .sort((a, b) => a - b);
      } else {
        const minUid = committedLastUid + 1;
        const matched = await client.search({ uid: `${minUid}:*` }, { uid: true });
        if (matched === false) {
          throw new Error(`IMAP 增量 SEARCH 被服务器拒绝 (${folderCfg.path})`);
        }
        // Strictly filter > committedLastUid because RFC 3501 treats N:* as including max UID even when max < N
        targetUids = (Array.isArray(matched) ? matched : [])
          .filter((u) => Number.isInteger(u) && u > committedLastUid)
          .sort((a, b) => a - b);
      }

      const fetchedRecords = [];
      let totalCreated = 0;
      let totalCrossFolderMatches = 0;

      for (let i = 0; i < targetUids.length; i += batchSize) {
        const chunkUids = targetUids.slice(i, i + batchSize);
        const range = chunkUids.join(',');
        const sourcesBatch = [];
        let chunkMaxUid = committedLastUid;

        for await (const msg of client.fetch(
          range,
          {
            uid: true,
            flags: true,
            envelope: true,
            internalDate: true,
            size: true,
            bodyStructure: true,
            source: true,
          },
          { uid: true },
        )) {
          if (msg.uid > chunkMaxUid) chunkMaxUid = msg.uid;

          const rawBytes = msg.source || Buffer.alloc(0);
          const rawEml = await writeRawBlob(store.vaultDir, rawBytes, 'eml');
          const parsed = parseRawEmail(rawBytes, msg.envelope);

          const fromAddr = parsed.from[0] || parsed.sender[0] || { name: '', address: 'unknown@unknown.invalid' };
          const senderHeaderAddr = parsed.sender[0] || null;
          const normFrom = normalizeNativeId('email', fromAddr.address);
          const normSender = senderHeaderAddr?.address ? normalizeNativeId('email', senderHeaderAddr.address) : null;
          const isDelegated = Boolean(normSender && normFrom && normSender !== normFrom);

          const extraFromAttrs = [];
          if (parsed.replyTo[0]?.address) {
            const normReplyTo = normalizeNativeId('email', parsed.replyTo[0].address);
            if (normReplyTo && normReplyTo !== normFrom) {
              extraFromAttrs.push({
                type: 'reply_to',
                rawValue: parsed.replyTo[0].address,
                normValue: normReplyTo,
                authority: 'observed',
                source: 'email_header',
              });
            }
          }

          const senderObj = buildEmailIdentityObj(fromAddr, {
            source: 'email_header_from',
            extraAttrs: extraFromAttrs,
          });
          const delegateObj = isDelegated
            ? buildEmailIdentityObj(senderHeaderAddr, { source: 'email_header_sender' })
            : null;

          const priorClues = parsed.messageIdKey
            ? store.findEmailCluesByMessageId(connectionId, parsed.messageIdKey)
            : [];
          const crossFolderMatches = priorClues
            .filter((c) => c.folder !== folderCfg.path || c.uid_validity !== currentUidValidity || c.uid !== msg.uid)
            .map((c) => ({
              sourceVersionId: c.source_version_id,
              folder: c.folder,
              uidValidity: c.uid_validity,
              uid: c.uid,
            }));
          if (crossFolderMatches.length > 0) totalCrossFolderMatches += 1;

          const occurredAt =
            parsed.dateIso ||
            (msg.internalDate ? new Date(msg.internalDate).toISOString() : new Date(nowMs).toISOString());

          const nativeId = `imap:${folderCfg.path}:${currentUidValidity}:${msg.uid}`;
          const metadata = {
            folder: folderCfg.path,
            uidValidity: currentUidValidity,
            uid: msg.uid,
            flags: [...(msg.flags || [])],
            subject: parsed.subject,
            messageId: parsed.messageId,
            messageIdNormalized: parsed.messageIdKey,
            inReplyTo: parsed.inReplyTo,
            references: parsed.references,
            from: parsed.from,
            senderHeader: parsed.sender,
            isDelegated,
            replyTo: parsed.replyTo,
            to: parsed.to,
            cc: parsed.cc,
            rawEml: {
              relativePath: rawEml.relativePath,
              contentHash: rawEml.contentHash,
              bytes: rawEml.bytes,
            },
            attachments: parsed.attachments,
            unparsedAttachments: parsed.unparsedAttachments,
            hasUnparsedAttachments: parsed.hasUnparsedAttachments,
            coverageGaps: parsed.coverageGaps,
            crossFolderMatches,
          };

          sourcesBatch.push({
            nativeId,
            version: 1,
            channel: 'email',
            occurredAt,
            allowedScope: folderCfg.allowedScope,
            sender: senderObj,
            delegate: delegateObj,
            text: parsed.text,
            metadata,
            mailClue: {
              folder: folderCfg.path,
              uidValidity: currentUidValidity,
              uid: msg.uid,
              messageId: parsed.messageIdKey,
              inReplyTo: parsed.inReplyToKey,
              references: parsed.references,
              fromAddress: normFrom,
              senderAddress: normSender || normFrom,
              isDelegated,
              hasUnparsedAttachments: parsed.hasUnparsedAttachments,
              attachments: parsed.attachments,
            },
          });

          fetchedRecords.push({
            uid: msg.uid,
            nativeId,
            messageId: parsed.messageId,
            isDelegated,
            hasUnparsedAttachments: parsed.hasUnparsedAttachments,
            crossFolderMatches,
          });
        }

        if (sourcesBatch.length > 0) {
          const cursorValue = JSON.stringify({
            connectionId,
            folder: folderCfg.path,
            uidValidity: currentUidValidity,
            lastUid: chunkMaxUid,
            highestModseq: mailbox.highestModseq != null ? String(mailbox.highestModseq) : null,
            lookbackDays,
            uidValidityChanged,
            previousUidValidity: uidValidityChanged ? prevState.uidValidity : null,
          });

          const ingestRes = await store.ingestSources({
            connection: connectionObj,
            project: folderCfg.projectId
              ? { id: folderCfg.projectId, name: folderCfg.projectName || folderCfg.path }
              : null,
            sources: sourcesBatch,
            cursor: {
              scopeKey: folderCfg.path,
              value: cursorValue,
              coverageStatus: 'complete',
            },
            enqueueIfAllDuplicate: false,
            nowMs,
          });

          committedLastUid = chunkMaxUid;
          committedCount += sourcesBatch.length;
          totalCreated += ingestRes.sources.filter((s) => s.created).length;
        }
      }

      if (targetUids.length === 0) {
        store.setSyncCursor({
          connection: connectionObj,
          scopeKey: folderCfg.path,
          value: JSON.stringify({
            connectionId,
            folder: folderCfg.path,
            uidValidity: currentUidValidity,
            lastUid: committedLastUid,
            highestModseq: mailbox.highestModseq != null ? String(mailbox.highestModseq) : null,
            lookbackDays,
            uidValidityChanged,
            previousUidValidity: uidValidityChanged ? prevState.uidValidity : null,
          }),
          coverageStatus: 'complete',
          connectionStatus: 'active',
          nowMs,
        });
      }

      return {
        ok: true,
        connectionId,
        folder: folderCfg.path,
        readOnly: Boolean(mailbox.readOnly),
        uidValidity: currentUidValidity,
        uidValidityChanged,
        lastUid: committedLastUid,
        fetchedCount: fetchedRecords.length,
        createdCount: totalCreated,
        crossFolderMatches: totalCrossFolderMatches,
        coverageStatus: 'complete',
        records: fetchedRecords,
      };
    } catch (error) {
      const revoked = isAuthError(error);
      const coverageStatus = !revoked && committedCount > 0 ? 'partial' : 'gap';
      const connectionStatus = revoked ? 'revoked' : 'error';

      store.setSyncCursor({
        connection: connectionObj,
        scopeKey: folderCfg.path,
        value: JSON.stringify({
          connectionId,
          folder: folderCfg.path,
          uidValidity: committedUidValidity,
          lastUid: committedLastUid,
          lookbackDays,
          lastError: error instanceof Error ? error.message : String(error),
        }),
        coverageStatus,
        connectionStatus,
        nowMs,
      });

      return {
        ok: false,
        connectionId,
        folder: folderCfg.path,
        uidValidity: committedUidValidity,
        lastUid: committedLastUid,
        coverageStatus,
        revoked,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      try {
        lock?.release();
      } catch {
        // ignore lock release failure on broken connection
      }
      if (ownClient) {
        try {
          if (client.usable) {
            await client.logout();
          } else {
            client.close();
          }
        } catch {
          try {
            client.close();
          } catch {
            // ignore close error
          }
        }
      }
    }
  }

  async function syncAll({ nowMs = now() } = {}) {
    const client = createClient();
    const results = [];
    try {
      await client.connect();
      for (const folder of folders) {
        results.push(await syncFolder(folder, { client, nowMs }));
      }
      return results;
    } catch (error) {
      const revoked = isAuthError(error);
      for (const folder of folders) {
        const prevCursor = store.getSyncCursor(connectionId, folder.path);
        const prevState = prevCursor?.parsedValue || {};
        store.setSyncCursor({
          connection: connectionObj,
          scopeKey: folder.path,
          value: JSON.stringify({
            ...prevState,
            connectionId,
            folder: folder.path,
            lastError: error instanceof Error ? error.message : String(error),
          }),
          coverageStatus: 'gap',
          connectionStatus: revoked ? 'revoked' : 'error',
          nowMs,
        });
        results.push({
          ok: false,
          connectionId,
          folder: folder.path,
          coverageStatus: 'gap',
          revoked,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return results;
    } finally {
      try {
        if (client.usable) {
          await client.logout();
        } else {
          client.close();
        }
      } catch {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    syncFolder,
    syncAll,
    getFolders: () => folders.map((f) => ({ ...f })),
  };
}
