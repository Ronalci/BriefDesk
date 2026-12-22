import { extractFeishuDocumentLinks, normalizeSourceDisplayText } from './source-display.mjs';
import { hasReusableSavedDraft, isAuthorizedReplySource, shouldOfferReplyDraft } from './reply-action.mjs';
import {
  $,
  buildHighlightedSourceParagraph,
  clearNode,
  el,
  formatLocalTime,
  showToast,
  svgIcon,
} from './dom.mjs';
import {
  CHANNEL_LABELS,
  DECISION_ACTIONS,
  WORK_ITEM_STATUS,
  setBoundedMapEntry,
  state,
} from './state.mjs';

export function documentLinkForCitation(evidence, value) {
  if (evidence.channel !== 'feishu') return null;
  const normalized = normalizeSourceDisplayText(value || '').trim();
  const links = extractFeishuDocumentLinks(normalized);
  if (links.length !== 1) return null;
  if (normalized.replace(/[.。!！?？]+$/u, '') !== links[0].url) return null;
  const metadata = (evidence.documentLinks || []).find((entry) => entry.url === links[0].url);
  return { ...links[0], ...(metadata || {}) };
}

export function evidenceContextLabel(evidence) {
  const channel = CHANNEL_LABELS[evidence.channel] || evidence.channel || '来源';
  const sourceLabel = evidence.sourceName || channel;
  const isEmail = ['email', 'msgraph'].includes(evidence.channel) || /邮箱|mail/i.test(sourceLabel);
  if (evidence.metadata?.subject) return String(evidence.metadata.subject);
  if (evidence.metadata?.conversationName) return String(evidence.metadata.conversationName);
  if (evidence.metadata?.chatName) return String(evidence.metadata.chatName);
  if (evidence.metadata?.roomName) return String(evidence.metadata.roomName);
  const chatType = evidence.metadata?.chatType || evidence.metadata?.chat_type;
  if (!isEmail) {
    const sender = evidence.sender?.displayName || '';
    if (chatType === 'p2p') {
      return [sourceLabel, sender ? `与 ${sender} 的单聊` : '单聊'].filter(Boolean).join(' · ');
    }
    if (chatType === 'group') {
      return `${sourceLabel} · 群聊`;
    }
    if (sourceLabel && sourceLabel !== channel) return `${sourceLabel} · ${channel}`;
    return sender ? `${channel} · ${sender}` : channel;
  }
  return sourceLabel;
}

export function evidenceCitationSourceText(evidence) {
  const channel = CHANNEL_LABELS[evidence.channel] || evidence.channel || '来源';
  const context = evidenceContextLabel(evidence);
  const parts = [];
  if (context) {
    parts.push(context.includes(channel) ? context : `${channel} · ${context}`);
  } else {
    parts.push(channel);
  }
  if (evidence.occurredAt) parts.push(formatLocalTime(evidence.occurredAt));
  return parts.join(' · ');
}

export function evidenceAttachmentLabels(evidence) {
  const labels = [];
  const attachments = Array.isArray(evidence.metadata?.attachments) ? evidence.metadata.attachments : [];
  for (const attachment of attachments) {
    if (!attachment) continue;
    if (typeof attachment === 'string' && attachment.trim()) {
      labels.push(attachment.trim());
    } else if (typeof attachment === 'object') {
      const name = String(attachment.name || attachment.filename || attachment.file_name || attachment.title || '').trim();
      if (name) labels.push(name);
    }
  }
  const singleFile = String(evidence.metadata?.file_name || evidence.metadata?.fileName || '').trim();
  if (singleFile) labels.push(singleFile);
  return [...new Set(labels)];
}

/**
 * O(1) in-place mobile pane toggle without rebuilding DOM or losing scroll/<details> state.
 */
export function updateEvidenceActivePane(pane) {
  state.evidence.activePane = pane;
  const traceLayout = $('trace-layout');
  if (traceLayout) traceLayout.dataset.activePane = pane;
  const summaryTab = $('evidence-tab-summary');
  const sourcesTab = $('evidence-tab-sources');
  if (summaryTab) {
    summaryTab.classList.toggle('active', pane === 'summary');
    summaryTab.setAttribute('aria-selected', String(pane === 'summary'));
  }
  if (sourcesTab) {
    sourcesTab.classList.toggle('active', pane === 'sources');
    sourcesTab.setAttribute('aria-selected', String(pane === 'sources'));
  }
}

/**
 * In-place citation selection update: toggles active citation card, active source excerpt,
 * and <mark> highlight class without tearing down DOM or collapsing <details>.
 */
export function updateEvidenceActiveCitation(idx, { scrollIntoView = true } = {}) {
  const item = state.evidence.item;
  if (!item) return;
  const evidenceList = item.evidence || [];
  state.evidence.activeCitationIdx = idx;
  updateEvidenceActivePane('sources');

  const conclusionPane = $('trace-conclusion');
  const sourcesBody = $('trace-sources-body');
  if (!conclusionPane || !sourcesBody) return;

  for (const btn of conclusionPane.querySelectorAll('.citation-card[data-citation-idx]')) {
    const active = Number(btn.dataset.citationIdx) === idx;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  const activeEv = evidenceList[idx] || null;
  const rawQuote = activeEv?.quote || '';
  const activeDisplayQuote = (activeEv?.channel === 'feishu' || activeEv?.channel === 'dingtalk')
    ? normalizeSourceDisplayText(rawQuote)
    : rawQuote;

  let targetCard = null;
  const idxToken = String(idx);
  for (const section of sourcesBody.querySelectorAll('.watch-source-excerpt')) {
    const tokens = (section.dataset.evidenceIndices || '').split(' ').filter(Boolean);
    const isActiveSection = tokens.includes(idxToken);
    section.classList.toggle('is-active', isActiveSection);
    if (isActiveSection) targetCard = section;

    for (const mark of section.querySelectorAll('mark[data-source-quote]')) {
      const isMatch = isActiveSection && Boolean(activeDisplayQuote) && mark.dataset.sourceQuote === activeDisplayQuote;
      mark.className = isMatch ? 'active-quote' : 'source-quote';
    }
  }

  if (scrollIntoView && targetCard) {
    targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

export function renderEvidenceView({ apiFetch, openWorkItemEvidence, loadBrief, openDraftDrawer }) {
  const item = state.evidence.item;
  if (!item) return;

  const conclusionPane = $('trace-conclusion');
  const sourcesBody = $('trace-sources-body');
  clearNode(conclusionPane);
  clearNode(sourcesBody);

  updateEvidenceActivePane(state.evidence.activePane);

  const candidate = item.candidate || {};
  const statusMeta = WORK_ITEM_STATUS[item.status] || { label: item.status, tone: 'tone-neutral' };
  const evidenceList = item.evidence || [];
  const activeCite = evidenceList[state.evidence.activeCitationIdx] || evidenceList[0] || null;
  const sources = new Map();
  evidenceList.forEach((citation, index) => {
    const key = citation.sourceVersionId || citation.id;
    if (!sources.has(key)) sources.set(key, []);
    sources.get(key).push({ citation, index });
  });

  // Left Column: Summary, Review Notes, Citations and Decision Actions
  const leftFrag = document.createDocumentFragment();
  const conclusionTop = el('div', { class: 'trace-conclusion-top' });
  conclusionTop.appendChild(
    el(
      'div',
      { class: 'trace-panel-heading' },
      el('span', { class: 'gov-meta', text: '行动建议' }),
      el('span', { class: `status-badge promise-badge ${statusMeta.tone}`, text: statusMeta.label }),
    ),
  );
  conclusionTop.appendChild(el('h2', { text: candidate.recommendation || item.title }));
  if (item.summary) {
    conclusionTop.appendChild(el('p', { class: 'trace-summary-text', text: item.summary }));
  }

  const riskLabels = {
    external_commitment: '涉及外部承诺，需要先核实',
    unresolved_unknowns: '关键事实尚未确认',
    cross_source_conflict: '不同来源的信息存在冲突',
    missing_source: '来源覆盖存在缺口',
  };
  const reviewNotes = [
    ...(candidate.conflictNotes || []),
    ...(candidate.unknowns || []),
    item.review?.verificationAction,
  ].filter((note, index, notes) => note && notes.indexOf(note) === index);
  if (reviewNotes.length) {
    conclusionTop.appendChild(
      el('ul', { class: 'trace-report-findings', 'aria-label': '待核实点' },
        ...reviewNotes.map((note) => el('li', { text: note }))),
    );
  }

  const objectLabel = [
    item.person_name || candidate.person,
    item.project_name || candidate.project,
    item.companyName,
  ].filter(Boolean).join(' · ');
  const reviewNoteSet = new Set(reviewNotes);
  const rawAttentionReason = candidate.attentionReason ||
    candidate.conflictNotes?.[0] ||
    candidate.unknowns?.[0] ||
    (candidate.riskTriggers || []).map((trigger) => riskLabels[trigger] || trigger).join('；');
  const attentionReason = rawAttentionReason && !reviewNoteSet.has(rawAttentionReason)
    ? rawAttentionReason
    : '';
  const context = [
    ['对象', objectLabel],
    ['原因', attentionReason],
    ['下一步建议', candidate.nextStep || item.review?.verificationAction],
  ].filter(([, value]) => value);
  const draftActionAllowed = shouldOfferReplyDraft(item) || hasReusableSavedDraft(item);
  const draftSourceKey = draftActionAllowed
    ? [...sources.entries()]
        .filter(([, entries]) => isAuthorizedReplySource(entries[0]?.citation))
        .sort((left, right) => (
          Date.parse(right[1][0].citation.occurredAt || 0) -
          Date.parse(left[1][0].citation.occurredAt || 0)
        ))[0]?.[0]
    : null;
  let draftButtonAssigned = false;
  const makeDraftButton = ({ asPrimary = false } = {}) => {
    const primary = !draftButtonAssigned;
    draftButtonAssigned = true;
    return el(
      'button',
      {
        type: 'button',
        class: asPrimary ? 'btn-secondary btn-sm source-draft-action icon-label' : 'watch-source-draft source-draft-action icon-label',
        ...(primary ? { id: 'open-draft-btn' } : {}),
        'aria-expanded': String(state.evidence.draftOpen),
        'aria-controls': 'draft-drawer',
        onClick: (evt) => openDraftDrawer(evt.currentTarget),
      },
      svgIcon('i-spark', 12, 12),
      el('span', { text: item.draft?.content ? '编辑回复草稿' : 'AI 生成回复' }),
    );
  };
  if (context.length) conclusionTop.appendChild(el('dl', { class: 'trace-meta-grid is-three-up' },
    ...context.map(([label, value]) => el('div', {}, el('dt', { text: label }), el('dd', { text: value }))),
  ));
  if (draftSourceKey) {
    conclusionTop.appendChild(el('div', { class: 'trace-quick-actions' }, makeDraftButton({ asPrimary: true })));
  }
  leftFrag.appendChild(conclusionTop);

  const noteInput = el('input', {
    type: 'text',
    class: 'decision-note-input',
    placeholder: '补充说明（可选）',
    'aria-label': '处理说明',
    value: state.evidence.decisionNotes.get(item.id) || '',
    onInput: (event) => setBoundedMapEntry(state.evidence.decisionNotes, item.id, event.currentTarget.value),
  });
  const needsVerification = ['pending_verification', 'stale'].includes(item.status) ||
    (candidate.unknowns || []).length > 0 ||
    Boolean(item.review?.verificationAction);
  const primaryAction = needsVerification ? 'verify'
    : item.status === 'published' ? 'proceed' : null;
  const decisionLabel = (action) => DECISION_ACTIONS.find((decision) => decision.action === action)?.label || '已记录';
  const makeDecisionButton = (decision) => el('button', {
    type: 'button',
    class: decision.action === primaryAction ? 'btn-primary btn-sm' : 'btn-secondary btn-sm',
    text: decision.label,
    onClick: async (event) => {
      const buttons = decisionBox.querySelectorAll('button');
      buttons.forEach((button) => { button.disabled = true; });
      const idempotencyKey = `ui-${item.id}-${decision.action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        const result = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/decisions`, {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({ action: decision.action, note: noteInput.value.trim(), idempotencyKey }),
        });
        state.evidence.decisionNotes.delete(item.id);
        showToast(`已记录「${decision.label}」 · ${WORK_ITEM_STATUS[result.workItemStatus]?.label || result.workItemStatus}`);
        if (state.activeScreen === 'evidence' && state.evidence.workItemId === item.id) {
          await openWorkItemEvidence(item.id, state.evidenceReturnTo, { pushHistory: false });
        }
        loadBrief();
      } catch (error) {
        if (error.status !== 401) showToast('记录失败，请重试。', { error: true });
        event.target.focus();
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
      }
    },
  });
  const decisionBody = el(
    'div',
    { class: 'decision-panel-body' },
    noteInput,
    el(
      'div',
      { class: 'decision-actions' },
      [...DECISION_ACTIONS]
        .sort((left, right) => Number(right.action === primaryAction) - Number(left.action === primaryAction))
        .map(makeDecisionButton),
    ),
  );
  const decisionBox = el(
    'details',
    { class: 'decision-panel', open: true },
    el(
      'summary',
      { class: 'decision-panel-summary' },
      el(
        'span',
        { class: 'decision-panel-title' },
        el('strong', { text: '处理这件事' }),
        el('span', { class: 'gov-meta', text: '记下下一步，或标记完成、静音' }),
      ),
      svgIcon('i-chevron', 13, 13),
    ),
    decisionBody,
  );

  if ((item.decisions || []).length > 0) {
    const latest = item.decisions[0];
    decisionBody.appendChild(
      el('p', {
        class: 'gov-meta tabular-nums',
        text: `上次处理：${decisionLabel(latest.action)}${latest.note ? ` · ${latest.note}` : ''} · ${formatLocalTime(latest.created_at)}`,
      }),
    );
  }

  const exportEvalBtn = el('button', {
    type: 'button',
    class: 'btn-ghost btn-sm',
    id: 'export-eval-case-btn',
    text: '导出脱敏评测样本',
    onClick: async () => {
      exportEvalBtn.disabled = true;
      try {
        const res = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/export-eval`, {
          method: 'POST',
          body: JSON.stringify({ note: state.evidence.decisionNotes.get(item.id) || '' }),
        });
        const blob = new Blob([JSON.stringify(res.evalCase, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = res.filename || 'eval-case.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(`已导出脱敏回归样本 ${res.filename}（已自动隐藏人名、邮箱与电话）`);
      } catch (err) {
        if (err.status !== 401) showToast(`导出评测样本失败: ${err.message}`, { error: true });
      } finally {
        exportEvalBtn.disabled = false;
      }
    },
  });
  decisionBody.appendChild(
    el('details', { class: 'eval-export-details' },
      el('summary', { text: '开发者工具' }),
      el('div', { class: 'eval-export-row' }, exportEvalBtn),
    ),
  );

  // Citations list
  leftFrag.appendChild(
    el(
      'div',
      { class: 'citation-heading', 'aria-label': `关键引用 ${evidenceList.length} 条，来自 ${sources.size} 份原文` },
      '关键引用',
      el('span', { text: String(evidenceList.length) }),
    ),
  );

  const citeList = el('div', { class: 'trace-citation-list' });
  evidenceList.forEach((ev, idx) => {
    const active = idx === state.evidence.activeCitationIdx;
    const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
    const citationDocument = isUnauthorized ? null : documentLinkForCitation(ev, ev.quote);
    const quoteText = isUnauthorized
      ? '受限原文引用已隐藏（未授权或已撤权）'
      : citationDocument?.title || normalizeSourceDisplayText(ev.quote || '') || '（无引文片段）';

    citeList.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: `citation citation-card${active ? ' active' : ''}`,
          'aria-pressed': String(active),
          dataset: { citationIdx: String(idx) },
          onClick: () => updateEvidenceActiveCitation(idx, { scrollIntoView: true }),
        },
        el('span', { class: 'citation-index tabular-nums', text: String(idx + 1).padStart(2, '0') }),
        el(
          'span',
          { class: 'citation-copy' },
          el('span', {
            class: 'citation-quote',
            text: quoteText,
            title: citationDocument?.title ? citationDocument.url : undefined,
          }),
          el('span', {
            class: 'citation-source tabular-nums',
            text: evidenceCitationSourceText(ev),
          }),
        ),
        svgIcon('i-chevron', 13, 13),
      ),
    );
  });
  leftFrag.appendChild(citeList);
  leftFrag.appendChild(decisionBox);
  conclusionPane.appendChild(leftFrag);

  // Right Column: Original Sources & Draft Trigger
  const rightFrag = document.createDocumentFragment();

  const sourceList = [...sources.values()].map((entries) => entries[0].citation);
  const channels = [...new Set(sourceList.map((source) => source.channel).filter(Boolean))];
  const paneLabel = channels.length > 0
    ? channels.map((channel) => CHANNEL_LABELS[channel] || channel).join('、')
    : '授权原文';
  const paneIcon = channels.length === 1 && channels[0] === 'email' ? 'i-mail' : 'i-evidence';
  rightFrag.appendChild(
    el(
      'div',
      { class: 'email-toolbar' },
      el(
        'div',
        { class: 'email-source icon-label' },
        svgIcon(paneIcon, 18, 18),
        el('span', { text: paneLabel }),
      ),
      el('span', {
        class: 'email-toolbar-count tabular-nums',
        text: `${sources.size} 份原文`,
      }),
    ),
  );

  if (evidenceList.length === 0) {
    rightFrag.appendChild(
      el(
        'div',
        { class: 'empty-state' },
        el('h3', { text: '暂无可展示原文' }),
        el('p', { text: '该事项尚未绑定可访问的原文版本。' }),
      ),
    );
  } else {
    for (const [sourceKey, entries] of sources) {
      const ev = entries[0].citation;
      const evidenceIndices = entries.map(({ index }) => index);
      const isActive = activeCite && entries.some(({ index }) => index === state.evidence.activeCitationIdx);
      const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
      const isMissing = ev.availability === 'missing';
      const sourceTitle = evidenceContextLabel(ev);

      if (isUnauthorized) {
        rightFrag.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-${ev.channel} is-unauthorized${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
              el('div', { class: 'watch-source-meta' },
                el('div', { class: 'watch-source-primary' },
                  el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
                  el('span', { class: 'status-badge tone-error', text: '未授权 / 已撤权' }),
                ),
              ),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '该来源未授权或已被撤权，受限原文及引文已按保密边界隐藏。',
            }),
          ),
        );
        continue;
      }

      if (isMissing) {
        rightFrag.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-${ev.channel} is-missing${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
              el('div', { class: 'watch-source-meta' },
                el('div', { class: 'watch-source-primary' },
                  el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
                  el('span', { class: 'status-badge tone-error', text: '原文缺失' }),
                ),
              ),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '原文文件缺失或定位失效，仅保留已授权引用。',
            }),
            entries.some(({ citation }) => citation.quote)
              ? el(
                  'ul',
                  { class: 'source-quote-list' },
                  ...entries
                    .map(({ citation }) => citation.quote)
                    .filter(Boolean)
                    .map((quote) => el('li', {}, el('blockquote', { class: 'watch-source-body', text: quote }))),
                )
              : null,
          ),
        );
        continue;
      }

      const quotes = entries.map(({ citation }) => citation.quote).filter(Boolean);
      const activeQuote = entries.find(({ index }) => index === state.evidence.activeCitationIdx)?.citation.quote || '';
      const displayOriginalText = (ev.channel === 'feishu' || ev.channel === 'dingtalk')
        ? normalizeSourceDisplayText(ev.originalText || '')
        : (ev.originalText || '');
      const displayQuotes = (ev.channel === 'feishu' || ev.channel === 'dingtalk')
        ? quotes.map((quote) => normalizeSourceDisplayText(quote)).filter(Boolean)
        : quotes;
      const displayActiveQuote = (ev.channel === 'feishu' || ev.channel === 'dingtalk')
        ? normalizeSourceDisplayText(activeQuote)
        : activeQuote;
      const documentLinks = ev.channel === 'feishu'
        ? extractFeishuDocumentLinks(displayOriginalText).map((link) => ({
            ...link,
            ...((ev.documentLinks || []).find((entry) => entry.url === link.url) || {}),
            url: link.url,
          }))
        : [];
      const isOnlyDocumentLink = documentLinks.length === 1
        && displayOriginalText.trim() === documentLinks[0].url;
      const attachmentLabels = evidenceAttachmentLabels(ev);
      const isOnlyAttachmentSummary = attachmentLabels.length > 0
        && /^\[(?:飞书|钉钉)(?:文件|图片|语音|视频|表情)(?:: [^\]]+)?\]$/u.test(displayOriginalText.trim());
      const { node: bodyNode, matchedQuotes } = buildHighlightedSourceParagraph(
        displayOriginalText,
        displayQuotes,
        displayActiveQuote,
      );
      const senderName = ev.sender?.displayName || item.person_name || candidate.person || '';
      const rawRecipients = ev.metadata?.to;
      const recipientLabel = Array.isArray(rawRecipients)
        ? rawRecipients.map((value) => {
            if (typeof value === 'string') return value;
            return value?.name || value?.address || value?.value || '';
          }).filter(Boolean).join('、')
        : typeof rawRecipients === 'string' ? rawRecipients : '';
      const isEmailChannel = ['email', 'msgraph'].includes(ev.channel) || /邮箱|mail/i.test(ev.sourceName || '');
      const preview = [];
      if (isEmailChannel) {
        if (senderName || recipientLabel) {
          preview.push(
            el(
              'div',
              { class: 'watch-email-meta icon-label' },
              svgIcon('i-mail', 13, 13),
              el('div', {},
                senderName ? el('b', { text: senderName }) : null,
                recipientLabel ? el('span', { text: `→ ${recipientLabel}` }) : null,
              ),
            ),
          );
        }
        if (ev.metadata?.subject && String(ev.metadata.subject) !== sourceTitle) {
          preview.push(el('div', { class: 'watch-email-subject', text: String(ev.metadata.subject) }));
        }
      } else {
        const contextLabel = senderName && senderName !== sourceTitle ? senderName : '';
        if (contextLabel) preview.push(el('div', { class: 'watch-source-context', text: contextLabel }));
      }
      if (!isOnlyDocumentLink && !isOnlyAttachmentSummary) preview.push(bodyNode);
      if (matchedQuotes < quotes.length) {
        preview.push(el('p', {
          class: 'watch-source-match-warn',
          text: '部分引文未能在原文中精确匹配，已保留完整原文供核对。',
        }));
      }
      for (const link of documentLinks) {
        preview.push(
          el(
            'a',
            {
              class: 'watch-source-doc-link',
              href: link.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: link.title ? `打开原文：${link.title}` : `打开原文：${link.url}`,
            },
            svgIcon('i-evidence', 18, 18),
            el(
              'span',
              { class: 'watch-source-doc-copy' },
              link.title ? el('span', { class: 'watch-source-doc-type', text: link.label }) : null,
              el('strong', { text: link.title || link.label }),
              link.title ? null : el('span', { class: 'watch-source-doc-url', text: link.url }),
            ),
            el(
              'span',
              { class: 'watch-source-doc-action' },
              el('span', { text: '打开原文' }),
              svgIcon('i-external-link', 13, 13),
            ),
          ),
        );
      }
      if (attachmentLabels.length) {
        preview.push(
          el(
            'div',
            { class: 'watch-source-attachments', 'aria-label': `附件 ${attachmentLabels.length} 个` },
            ...attachmentLabels.map((label) => el(
              'span',
              { class: 'watch-source-attachment icon-label', title: `附件：${label}` },
              svgIcon('i-paperclip', 13, 13),
              el('span', { text: label }),
            )),
          ),
        );
      }
      rightFrag.appendChild(
        el(
          'section',
          {
            class: `watch-source-excerpt is-${ev.channel}${isActive ? ' is-active' : ''}`,
            dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
          },
          el(
            'div',
            { class: 'watch-source-heading' },
            el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
            el(
              'div',
              { class: 'watch-source-meta' },
              el(
                'div',
                { class: 'watch-source-primary' },
                el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
              ),
              draftSourceKey === sourceKey ? makeDraftButton() : null,
            ),
          ),
          el('div', { class: 'watch-source-preview' }, ...preview),
        ),
      );
    }
  }
  sourcesBody.appendChild(rightFrag);
}
