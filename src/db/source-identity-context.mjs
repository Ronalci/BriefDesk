import { prepareCached } from './schema.mjs';

const ensuredDbs = new WeakSet();

export function ensureSourceIdentityContextTable(db) {
  if (!db || ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_identity_context (
      source_version_id TEXT PRIMARY KEY REFERENCES source_version(id) ON DELETE CASCADE,
      chat_id TEXT,
      conversation_id TEXT,
      message_id TEXT,
      in_reply_to TEXT,
      references_json TEXT,
      participant_emails_json TEXT,
      participant_natives_json TEXT
    );
  `);
  ensuredDbs.add(db);
}

function normalizeEmailLight(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  const angle = trimmed.match(/<([^>]+)>/);
  const candidate = (angle ? angle[1] : trimmed).replace(/^mailto:/i, '').trim();
  return candidate.includes('@') ? candidate : '';
}

export function extractSourceIdentityContext(metadata = null, mailClue = null) {
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const chatId =
    meta.chatId ||
    meta.chat_id ||
    meta.roomid ||
    meta.roomId ||
    null;
  const conversationId = meta.conversationId || null;
  const messageId = mailClue?.messageId || meta.messageIdNormalized || meta.messageId || null;
  const inReplyTo = mailClue?.inReplyTo || meta.inReplyTo || null;
  const references = Array.isArray(mailClue?.references) && mailClue.references.length > 0
    ? mailClue.references
    : (Array.isArray(meta.references) ? meta.references : []);

  const emails = new Set();
  if (mailClue?.fromAddress) {
    const ne = normalizeEmailLight(mailClue.fromAddress);
    if (ne) emails.add(ne);
  }
  for (const field of ['from', 'to', 'cc', 'replyTo']) {
    const list = meta[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const addr = typeof entry === 'string' ? entry : entry?.address || entry?.emailAddress?.address;
      const ne = normalizeEmailLight(addr);
      if (ne) emails.add(ne);
    }
  }

  const natives = new Set();
  if (Array.isArray(meta.tolist)) {
    for (const targetNative of meta.tolist) {
      if (targetNative !== null && targetNative !== undefined && String(targetNative).trim()) {
        natives.add(String(targetNative));
      }
    }
  }
  if (Array.isArray(meta.mentions)) {
    for (const m of meta.mentions) {
      const targetNative = m?.id?.open_id || m?.open_id || m?.id || null;
      if (targetNative) natives.add(String(targetNative));
    }
  }

  return {
    chatId: chatId ? String(chatId) : null,
    conversationId: conversationId ? String(conversationId) : null,
    messageId: messageId ? String(messageId) : null,
    inReplyTo: inReplyTo ? String(inReplyTo) : null,
    references,
    participantEmails: [...emails],
    participantNatives: [...natives],
  };
}

export function upsertSourceIdentityContextTx(db, sourceVersionId, metadata, mailClue = null) {
  ensureSourceIdentityContextTable(db);
  const ctx = extractSourceIdentityContext(metadata, mailClue);
  prepareCached(
    db,
    `INSERT OR REPLACE INTO source_identity_context
     (source_version_id, chat_id, conversation_id, message_id, in_reply_to, references_json, participant_emails_json, participant_natives_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sourceVersionId,
    ctx.chatId,
    ctx.conversationId,
    ctx.messageId,
    ctx.inReplyTo,
    JSON.stringify(ctx.references),
    JSON.stringify(ctx.participantEmails),
    JSON.stringify(ctx.participantNatives),
  );
  return ctx;
}
