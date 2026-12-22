function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

const INTERNAL_ID_PATTERN = /^(?:oc|ou|on|om|cli|wm|wo|wr)_[a-zA-Z0-9_-]+$/;

export function normalizeConversationName(value, rejectedIds = []) {
  const name = normalizeText(value);
  if (!name || name.length > 200) return '';
  if (rejectedIds.some((id) => normalizeText(id) === name)) return '';
  if (INTERNAL_ID_PATTERN.test(name)) return '';
  return name;
}

export function normalizeConversationMode(value) {
  const mode = normalizeText(value).toLowerCase();
  if (['p2p', 'direct', 'single'].includes(mode)) return 'p2p';
  if (['group', 'topic', 'multi'].includes(mode)) return 'group';
  return '';
}

function parseScope(scopeOrJson) {
  let scope = scopeOrJson;
  if (typeof scope === 'string') {
    try {
      scope = JSON.parse(scope);
    } catch {
      scope = null;
    }
  }
  return scope && typeof scope === 'object' && !Array.isArray(scope) ? scope : null;
}

function entryConversationName(entry, knownIds = []) {
  if (!entry) return '';
  if (typeof entry === 'string') return normalizeConversationName(entry, knownIds);
  if (typeof entry !== 'object') return '';
  return normalizeConversationName(
    entry.conversationName || entry.displayName || entry.chatName || entry.roomName || entry.name || entry.title,
    knownIds,
  );
}

function configuredConversationNames(scope, { channel = '', chatId = '', roomId = '' } = {}) {
  if (!scope) return '';
  const contextId = normalizeText(channel === 'wecom' ? roomId || chatId : chatId || roomId);
  if (!contextId) return '';

  for (const field of ['chatNames', 'roomNames', 'conversationNames']) {
    const entries = scope[field];
    if (!entries || typeof entries !== 'object') continue;
    if (Array.isArray(entries)) {
      const match = entries.find((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        return [entry.chatId, entry.roomId, entry.roomid, entry.id].some((id) => normalizeText(id) === contextId);
      });
      const name = entryConversationName(match, [contextId]);
      if (name) return name;
      continue;
    }
    const name = entryConversationName(entries[contextId], [contextId]);
    if (name) return name;
  }

  const collections = channel === 'wecom'
    ? [scope.rooms, scope.approvedRooms, scope.chats]
    : [scope.chats];
  for (const entries of collections) {
    if (!entries || typeof entries !== 'object') continue;
    if (Array.isArray(entries)) {
      const match = entries.find((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        return [entry.chatId, entry.roomId, entry.roomid, entry.id].some((id) => normalizeText(id) === contextId);
      });
      const name = entryConversationName(match, [contextId]);
      if (name) return name;
      continue;
    }
    const direct = entries[contextId];
    const name = entryConversationName(direct, [contextId]);
    if (name) return name;
    for (const entry of Object.values(entries)) {
      if (!entry || typeof entry !== 'object') continue;
      if (![entry.chatId, entry.roomId, entry.roomid, entry.id].some((id) => normalizeText(id) === contextId)) continue;
      const matchedName = entryConversationName(entry, [contextId]);
      if (matchedName) return matchedName;
    }
  }
  return '';
}

function entryConversationMode(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return normalizeConversationMode(
    entry.chatMode || entry.chat_mode || entry.roomMode || entry.mode || entry.type,
  );
}

export function conversationModeFromScope(scopeOrJson, { channel = '', chatId = '', roomId = '' } = {}) {
  const scope = parseScope(scopeOrJson);
  if (!scope) return '';
  const contextId = normalizeText(channel === 'wecom' ? roomId || chatId : chatId || roomId);
  if (!contextId) return '';

  for (const field of ['chatModes', 'roomModes', 'conversationModes']) {
    const entries = scope[field];
    if (!entries || typeof entries !== 'object') continue;
    const raw = Array.isArray(entries)
      ? entries.find((entry) => entry && [entry.chatId, entry.roomId, entry.roomid, entry.id]
        .some((id) => normalizeText(id) === contextId))
      : entries[contextId];
    const mode = normalizeConversationMode(raw && typeof raw === 'object' ? entryConversationMode(raw) : raw);
    if (mode) return mode;
  }

  const collections = channel === 'wecom'
    ? [scope.rooms, scope.approvedRooms, scope.chats]
    : [scope.chats];
  for (const entries of collections) {
    if (!entries || typeof entries !== 'object') continue;
    const candidates = Array.isArray(entries)
      ? entries.filter((entry) => entry && [entry.chatId, entry.roomId, entry.roomid, entry.id]
        .some((id) => normalizeText(id) === contextId))
      : Object.entries(entries)
        .filter(([id, entry]) => id === contextId || (entry && [entry.chatId, entry.roomId, entry.roomid, entry.id]
          .some((candidate) => normalizeText(candidate) === contextId)))
        .map(([, entry]) => entry);
    for (const entry of candidates) {
      const mode = entryConversationMode(entry);
      if (mode) return mode;
    }
  }
  return '';
}

export function conversationNameFromScope(scopeOrJson, options = {}) {
  return configuredConversationNames(parseScope(scopeOrJson), options);
}

export function conversationNameFromEvidence({
  channel = '',
  metadata = {},
  senderName = '',
  scope = null,
} = {}) {
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const explicitName = normalizeConversationName(
    meta.conversationName || meta.chatName || meta.chat_name || meta.roomName || meta.room_name,
  );

  const normalizedChannel = normalizeText(channel).toLowerCase();
  const safeSenderName = normalizeConversationName(senderName);
  if (['email', 'gmail', 'outlook', 'msgraph'].includes(normalizedChannel)) {
    return normalizeConversationName(meta.subject) || explicitName || safeSenderName;
  }

  const parsedScope = parseScope(scope);
  const chatId = normalizeText(meta.chatId || meta.chat_id);
  const roomId = normalizeText(meta.roomId || meta.roomid);
  const mode = normalizeConversationMode(meta.chatMode || meta.chat_mode) || conversationModeFromScope(parsedScope, {
    channel: normalizedChannel,
    chatId,
    roomId,
  });
  const scopedName = configuredConversationNames(parsedScope, {
    channel: normalizedChannel,
    chatId,
    roomId,
  });
  if (mode === 'p2p') return safeSenderName || explicitName || scopedName;
  if (mode === 'group') {
    if (explicitName || scopedName) return explicitName || scopedName;
    if (normalizedChannel === 'feishu') return '飞书群聊';
    if (normalizedChannel === 'dingtalk') return '钉钉群聊';
    if (normalizedChannel === 'wecom') return '企业微信群聊';
  }
  if (explicitName || scopedName) return explicitName || scopedName;
  if (safeSenderName) return safeSenderName;
  if (normalizedChannel === 'feishu') return chatId ? '飞书群聊' : '';
  if (normalizedChannel === 'dingtalk') return chatId ? '钉钉会话' : '';
  if (normalizedChannel === 'wecom') return roomId ? '企业微信会话' : '';
  return '';
}

export function organizationNameFromScope(scopeOrJson) {
  const scope = parseScope(scopeOrJson);
  if (!scope) return '';
  return normalizeText(scope.organizationName);
}

export function formatConnectionLabel(displayName, organizationName) {
  const name = normalizeText(displayName);
  const organization = normalizeText(organizationName);
  if (!name) return organization;
  if (!organization || name === organization || name.endsWith(` · ${organization}`)) return name;
  return `${name} · ${organization}`;
}
