import '../collectors/builtin-channels.mjs';
import { defaultChannelRegistry, formatMissingConfigLog } from '../collectors/channel-registry.mjs';

/**
 * Create a registry-driven multi-channel notifier from environment variables.
 *
 * Inspects every notify-capable channel registered in `channelRegistry`:
 *  - Starts notifiers whose env keys are complete (e.g., Feishu, DingTalk).
 *  - Logs clear missing-config diagnostics for disabled channels without running platform code.
 *  - Preserves single-channel notifier interface (`send`, `getPolicy`, `getApprovedOpenIds`, `isRecipientApproved`)
 *    so `scheduler.mjs` works seamlessly across Feishu and DingTalk.
 */
export function createConfiguredNotifiers({
  store,
  env = process.env,
  registry = defaultChannelRegistry,
  fetchRequest = fetch,
  logger = null,
} = {}) {
  const diagnostics = registry.diagnoseNotifyEnv(env);
  const notifiers = new Map();

  for (const diag of diagnostics) {
    if (!diag.enabled) {
      if (logger?.info) {
        logger.info(formatMissingConfigLog({ scope: 'notify', channel: diag.channel, missing: diag.missing }));
      }
      continue;
    }
    const descriptor = registry.get(diag.channel);
    if (!descriptor?.buildNotifier) continue;
    notifiers.set(diag.channel, descriptor.buildNotifier({ store, env, fetchRequest }));
  }

  const preferredChannel = String(env.BRIEFDESK_NOTIFY_CHANNEL || '').trim().toLowerCase();
  const defaultChannel =
    (preferredChannel && notifiers.has(preferredChannel) ? preferredChannel : null) ||
    (notifiers.has('feishu') ? 'feishu' : null) ||
    [...notifiers.keys()][0] ||
    null;

  if (!defaultChannel) {
    return {
      notifier: null,
      notifiers,
      activeChannels: [],
      defaultChannel: null,
      diagnostics,
    };
  }

  function resolveTarget(channel) {
    const requested = String(channel || '').trim().toLowerCase();
    if (requested && notifiers.has(requested)) return notifiers.get(requested);
    return notifiers.get(defaultChannel) || null;
  }

  const router = {
    channel: defaultChannel,
    listActiveChannels: () => [...notifiers.keys()],
    getNotifier: (channel) => resolveTarget(channel),
    getDiagnostics: () => diagnostics,
    async send(args = {}) {
      const target = resolveTarget(args.channel);
      if (!target) {
        throw Object.assign(new Error('notifier_not_configured'), { code: 'notifier_not_configured', statusCode: 503 });
      }
      return target.send(args);
    },
    isRecipientApproved(id, channel = null) {
      const target = resolveTarget(channel);
      return target?.isRecipientApproved ? target.isRecipientApproved(id) : Boolean(id);
    },
    getApprovedOpenIds(channel = null) {
      const target = resolveTarget(channel);
      return target?.getApprovedOpenIds ? target.getApprovedOpenIds() : null;
    },
    getPolicy(channel = null) {
      const target = resolveTarget(channel);
      return target?.getPolicy
        ? target.getPolicy()
        : { approvedOpenIds: null, allowedScopes: null, allowedConnectionIds: null };
    },
  };

  return {
    notifier: router,
    notifiers,
    activeChannels: [...notifiers.keys()],
    defaultChannel,
    diagnostics,
  };
}
