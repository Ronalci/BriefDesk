/**
 * Plugin-style Channel Self-Registry for BriefDesk.
 *
 * Inspired by MuseBot's channel registry pattern and adapted to BriefDesk's
 * read-only collector, realtime stream, preflight probe, and notifier lifecycle:
 * adding a new channel means registering a descriptor module instead of
 * editing central switch/if chains in runner, preflight, routes, or worker.
 */

function normalizeToken(value) {
  return String(value || '').trim().toLowerCase();
}

export function createChannelRegistry() {
  /** @type {Map<string, object>} */
  const channels = new Map();
  /** @type {Map<string, string>} */
  const tokenToChannelId = new Map();

  function register(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') {
      throw new Error('channel_registry: descriptor object is required');
    }
    const id = normalizeToken(descriptor.id);
    if (!id) {
      throw new Error('channel_registry: channel id is required');
    }

    const tokens = new Set([id]);
    for (const alias of descriptor.aliases || []) {
      const norm = normalizeToken(alias);
      if (norm) tokens.add(norm);
    }
    for (const token of descriptor.providerTokens || []) {
      const norm = normalizeToken(token);
      if (norm) tokens.add(norm);
    }

    const normalized = Object.freeze({
      id,
      label: String(descriptor.label || id),
      mark: String(descriptor.mark || descriptor.label?.slice(0, 1) || id.slice(0, 2).toUpperCase()),
      aliases: Object.freeze([...new Set((descriptor.aliases || []).map(normalizeToken).filter(Boolean))]),
      providerTokens: Object.freeze([...tokens]),
      supportsPolling: descriptor.supportsPolling !== false,
      supportsRealtime: Boolean(descriptor.supportsRealtime),
      realtimeDefault: Boolean(descriptor.realtimeDefault),
      supportsNotify: Boolean(descriptor.supportsNotify || typeof descriptor.buildNotifier === 'function'),
      supportsSourceRegistration: Boolean(typeof descriptor.normalizeRegistration === 'function'),
      missingConfig: typeof descriptor.missingConfig === 'function' ? descriptor.missingConfig : () => [],
      missingRealtimeConfig:
        typeof descriptor.missingRealtimeConfig === 'function'
          ? descriptor.missingRealtimeConfig
          : typeof descriptor.missingConfig === 'function'
            ? descriptor.missingConfig
            : () => [],
      missingNotifyEnv: typeof descriptor.missingNotifyEnv === 'function' ? descriptor.missingNotifyEnv : null,
      normalizeRegistration:
        typeof descriptor.normalizeRegistration === 'function' ? descriptor.normalizeRegistration : null,
      validateCredentialShape:
        typeof descriptor.validateCredentialShape === 'function' ? descriptor.validateCredentialShape : null,
      probe: typeof descriptor.probe === 'function' ? descriptor.probe : null,
      testDraft: typeof descriptor.testDraft === 'function' ? descriptor.testDraft : null,
      buildCollector: typeof descriptor.buildCollector === 'function' ? descriptor.buildCollector : null,
      buildNotifier: typeof descriptor.buildNotifier === 'function' ? descriptor.buildNotifier : null,
      describeConversation:
        typeof descriptor.describeConversation === 'function' ? descriptor.describeConversation : null,
    });

    channels.set(id, normalized);
    for (const token of tokens) {
      tokenToChannelId.set(token, id);
    }
    return normalized;
  }

  function unregister(idOrToken) {
    const id = normalizeToken(idOrToken);
    const existing = channels.get(id);
    if (!existing) return false;
    channels.delete(id);
    for (const [token, mappedId] of tokenToChannelId.entries()) {
      if (mappedId === id) tokenToChannelId.delete(token);
    }
    return true;
  }

  function get(idOrToken) {
    const key = normalizeToken(idOrToken);
    if (!key) return null;
    if (channels.has(key)) return channels.get(key);
    const mapped = tokenToChannelId.get(key);
    return mapped ? channels.get(mapped) || null : null;
  }

  function resolveToken(rawToken) {
    const key = normalizeToken(rawToken);
    if (!key) return null;
    return tokenToChannelId.get(key) || null;
  }

  function list() {
    return [...channels.values()];
  }

  function has(idOrToken) {
    return Boolean(get(idOrToken));
  }

  /**
   * Check env-level notifier / daemon channel readiness without executing platform code.
   * Mirrors MuseBot's startup diagnostics: reports exact missing env keys per channel.
   */
  function diagnoseNotifyEnv(env = process.env) {
    const diagnostics = [];
    for (const ch of channels.values()) {
      if (!ch.supportsNotify || typeof ch.missingNotifyEnv !== 'function') continue;
      const missing = (ch.missingNotifyEnv(env) || []).filter(Boolean);
      diagnostics.push({
        channel: ch.id,
        label: ch.label,
        enabled: missing.length === 0,
        missing,
      });
    }
    return diagnostics;
  }

  /**
   * Check all active connections in store against their registered channel requirements.
   * Never exposes secret values — only reports missing config key names.
   */
  function diagnoseConnections({ store, nowMs = Date.now(), realtimeStatuses = null } = {}) {
    if (!store || typeof store.listConnectionMetadata !== 'function') return [];
    const connections = store.listConnectionMetadata({ nowMs }) || [];
    const results = [];

    for (const conn of connections) {
      const descriptor = get(conn.scope?.provider) || get(conn.channel);
      let credData = null;
      let credError = null;
      try {
        const credMeta = store.getCredentialMetadata?.({ connectionId: conn.id, nowMs });
        if (credMeta) {
          const loaded = store.loadConnectionCredential?.({
            connectionId: conn.id,
            kind: credMeta.kind,
            allowNonActive: true,
            nowMs,
          });
          credData = loaded?.data || null;
        }
      } catch (err) {
        credError = err instanceof Error ? err.message : String(err);
      }

      const missing = descriptor
        ? (descriptor.missingConfig(conn, credData) || []).filter(Boolean)
        : [];
      const realtimeMissing = descriptor?.supportsRealtime
        ? (descriptor.missingRealtimeConfig(conn, credData) || []).filter(Boolean)
        : [];
      const realtime =
        realtimeStatuses instanceof Map
          ? realtimeStatuses.get(conn.id) || null
          : realtimeStatuses && typeof realtimeStatuses === 'object'
            ? realtimeStatuses[conn.id] || null
            : null;

      results.push({
        connectionId: conn.id,
        displayName: conn.displayName || conn.id,
        channel: conn.channel,
        registeredChannel: descriptor?.id || null,
        status: conn.status,
        supportsPolling: descriptor?.supportsPolling ?? false,
        supportsRealtime: descriptor?.supportsRealtime ?? false,
        ready: Boolean(descriptor) && conn.status === 'active' && missing.length === 0 && !credError,
        missing,
        realtimeReady:
          Boolean(descriptor?.supportsRealtime) &&
          conn.status === 'active' &&
          conn.scope?.realtime !== false &&
          realtimeMissing.length === 0 &&
          !credError,
        realtimeMissing,
        credentialError: credError,
        realtime,
      });
    }

    return results;
  }

  function describeChannels() {
    return list().map((ch) => ({
      id: ch.id,
      label: ch.label,
      mark: ch.mark,
      aliases: ch.aliases,
      supportsPolling: ch.supportsPolling,
      supportsRealtime: ch.supportsRealtime,
      realtimeDefault: ch.realtimeDefault,
      supportsNotify: ch.supportsNotify,
      supportsSourceRegistration: ch.supportsSourceRegistration,
    }));
  }

  return {
    register,
    unregister,
    get,
    has,
    resolveToken,
    list,
    diagnoseNotifyEnv,
    diagnoseConnections,
    describeChannels,
  };
}

export const defaultChannelRegistry = createChannelRegistry();

export function registerChannel(descriptor) {
  return defaultChannelRegistry.register(descriptor);
}

export function getChannel(idOrToken) {
  return defaultChannelRegistry.get(idOrToken);
}

export function listChannels() {
  return defaultChannelRegistry.list();
}

export function resolveRegisteredChannel(rawToken) {
  return defaultChannelRegistry.resolveToken(rawToken);
}

export function diagnoseChannelEnv(env = process.env) {
  return defaultChannelRegistry.diagnoseNotifyEnv(env);
}

export function formatMissingConfigLog({ scope = 'channel', channel, connectionId = null, missing = [] }) {
  const parts = [`[${scope}] disabled, missing config`, `channel=${channel}`];
  if (connectionId) parts.push(`connection=${connectionId}`);
  parts.push(`missing=[${missing.join(', ')}]`);
  return parts.join(' ');
}
