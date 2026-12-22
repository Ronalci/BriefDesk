import { normalizeSourceDisplayText } from './source-display.mjs';
import {
  $,
  clearNode,
  createJianIllustration,
  el,
  formatLocalTime,
  initialsOf,
  safeHttpUrl,
  svgIcon,
} from './dom.mjs';
import { CHANNEL_LABELS, state } from './state.mjs';

const CONTACT_RECORD_FIELDS = {
  name: '姓名', en_name: '英文名', nickname: '昵称', remark_name: '备注名',
  company: '公司', corp_name: '企业名称', remark_corp_name: '备注公司',
  organization: '组织', org: '组织', title: '职位', job_title: '职位',
  email: '邮箱', phone: '电话', mobile: '手机号', department: '部门', city: '城市',
  birth_month: '出生年月', birthday: '出生年月', birth_date: '出生年月', date_of_birth: '出生年月',
  open_id: 'Open ID', union_id: 'Union ID', user_id: 'User ID',
};

const CONTACT_BIRTH_FIELDS = ['birth_month', 'birthday', 'birth_date', 'date_of_birth'];

export function formatBirthMonth(value) {
  const match = /^(\d{4})[-/](0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01]))?$/.exec(String(value || '').trim());
  return match && Number(match[1]) > 0 ? `${match[1]} 年 ${Number(match[2])} 月` : '';
}

export function renderContactList({ onSelectPerson }) {
  const container = $('contact-rows');
  clearNode(container);
  const people = state.relationships.people;
  if (people.length === 0) {
    container.appendChild(
      el('p', { class: 'gov-meta', style: 'padding: 12px 8px;', text: '暂无联系人数据' }),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const person of people) {
    const isActive = person.id === state.relationships.selectedPersonId;
    const channelsText = (person.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ');
    const subText = person.openWorkItemCount > 0
      ? `${person.openWorkItemCount} 项待跟进 · ${channelsText || '已归档'}`
      : `${person.messageCount || 0} 条记录 · ${channelsText || '已归档'}`;

    frag.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: `contact-row${isActive ? ' active' : ''}`,
          'aria-pressed': String(isActive),
          dataset: { personId: person.id },
          onClick: () => {
            state.relationships.selectedPersonId = person.id;
            state.relationships.mobileDetailOpen = true;
            $('contact-layout').classList.add('is-detail-open');
            for (const btn of container.querySelectorAll('.contact-row')) {
              const selected = btn.dataset.personId === person.id;
              btn.classList.toggle('active', selected);
              btn.setAttribute('aria-pressed', String(selected));
            }
            onSelectPerson(person.id);
          },
        },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el(
          'span',
          { class: 'contact-row-text' },
          el('b', { text: person.display_name || person.id }),
          el('span', { class: 'contact-row-sub', text: subText }),
        ),
      ),
    );
  }
  container.appendChild(frag);
}

export function renderEmptyPersonDetail({ onAddSource, onSwitchDemo } = {}) {
  $('contact-layout')?.classList.add('is-empty');
  const detailBody = $('contact-detail-body');
  const followup = $('contact-followup');
  clearNode(detailBody);
  clearNode(followup);
  const actions = [];
  if (typeof onAddSource === 'function') {
    actions.push(el('button', {
      type: 'button',
      class: 'btn-primary btn-sm',
      text: '添加来源',
      onClick: onAddSource,
    }));
  }
  if (!state.sampleData && state.demoPreviewAvailable && typeof onSwitchDemo === 'function') {
    actions.push(el('button', {
      type: 'button',
      class: 'btn-secondary btn-sm',
      text: '查看样例',
      onClick: onSwitchDemo,
    }));
  }
  detailBody.appendChild(
    el(
      'div',
      { class: 'empty-state' },
      createJianIllustration(),
      el('h3', { text: '暂无已识别联系人' }),
      el('p', { text: '接入邮箱或群聊并完成同步后，BriefDesk 会自动建立联系人档案并汇聚跨渠道时间线。' }),
      actions.length ? el('div', { class: 'empty-actions' }, ...actions) : null,
    ),
  );
}

export function renderContactRecord(data) {
  const body = $('contact-record-body');
  clearNode(body);
  const { person, timeline = [] } = data;
  const profile = person.profile || {};
  const identities = person.identities || [];
  const attrs = person.attrs || [];
  const affiliations = person.affiliations || [];
  const connectionById = new Map(state.governance.connections.map((connection) => [connection.id, connection]));
  const accountById = new Map(identities.map((identity) => [identity.id, identity]));
  const channels = [...new Set(identities.map((identity) => CHANNEL_LABELS[identity.channel] || identity.channel).filter(Boolean))];
  const priorityLabels = { high: '高', normal: '普通', low: '低' };

  function valuesFor(types, format = (value) => value) {
    return [...new Set(attrs.filter((attr) => types.includes(attr.type) && attr.authority !== 'inferred')
      .map((attr) => format(attr.raw_value ?? attr.norm_value)).filter(Boolean))].join('、');
  }

  function recordFields(entries) {
    return el('dl', { class: 'contact-record-fields' }, entries.map(([label, value]) => el('div', {},
      el('dt', { text: label }), el('dd', { text: value }),
    )));
  }

  const company = profile.companyName || person.employmentCompany ||
    valuesFor(['company', 'corp_name', 'remark_corp_name', 'organization', 'org']);
  const birthMonth = formatBirthMonth(profile.birthMonth) || valuesFor(CONTACT_BIRTH_FIELDS, formatBirthMonth);
  const email = profile.email || valuesFor(['email']) ||
    [...new Set(identities.filter((identity) => identity.channel === 'email').map((identity) => identity.native_id).filter(Boolean))].join('、');
  const jobTitle = profile.jobTitle || affiliations.find((entry) => entry.current)?.title || valuesFor(['title', 'job_title']);
  const primaryAffiliation = affiliations.find((entry) => entry.company === company && (!entry.title || entry.title === jobTitle) && (entry.since || entry.until));
  const tenureLabel = primaryAffiliation
    ? `${primaryAffiliation.since || '起始未记录'} 至 ${primaryAffiliation.until || '今'}`
    : null;
  const baseFields = [
    ['任职公司', company || '未记录'],
    ['职位', jobTitle || '未记录'],
    ['任职时间', tenureLabel],
    ['出生年月', birthMonth || null],
    ['邮箱', email],
    ['电话', profile.phone || valuesFor(['phone', 'mobile'])],
    ['分类', profile.category],
    ['优先级', priorityLabels[person.priority]],
    ['关联公司', person.company && person.company !== company ? person.company : null],
    ['备注', profile.notes],
  ].filter(([, value]) => value);

  const visibleAffiliations = affiliations.filter((entry) => {
    if (entry === primaryAffiliation) return false;
    const sameAsPrimary = entry.company === company && (!entry.title || entry.title === jobTitle);
    return !sameAsPrimary || Boolean(entry.since || entry.until);
  });

  const frag = document.createDocumentFragment();
  frag.appendChild(el('header', { class: 'contact-record-header' },
    el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
    el('div', {},
      el('h2', { text: person.display_name || '未命名联系人' }),
      channels.length ? el('p', { text: channels.join(' · ') }) : null,
    ),
  ));
  frag.appendChild(el('section', { class: 'contact-record-section', 'aria-label': '基本资料' },
    el('h3', { text: '基本资料' }),
    recordFields(baseFields),
    visibleAffiliations.length ? el('ul', { class: 'contact-record-employment', 'aria-label': '任职记录' },
      visibleAffiliations.map((entry) => el('li', {},
        el('strong', { text: entry.company }),
        el('span', { text: [
          entry.title,
          entry.since || entry.until ? `${entry.since || '起始未记录'} 至 ${entry.until || '今'}` : null,
        ].filter(Boolean).join(' · ') }),
      )),
    ) : null,
  ));

  const sources = new Map();
  function sourceFor(id, label, channel) {
    if (!sources.has(id)) {
      const connection = connectionById.get(id);
      sources.set(id, {
        label: connection?.sourceLabel || connection?.displayName || label,
        channel: connection?.channel || channel,
        status: connection?.status,
        coverage: connection?.coverageStatus,
        lastSyncedAt: connection?.lastSyncedAt,
        records: new Set(),
        accounts: new Set(),
        lastAt: null,
      });
    }
    return sources.get(id);
  }
  for (const item of timeline) {
    if (!item.connectionId) continue;
    const source = sourceFor(item.connectionId, item.sourceName || '未命名来源', item.channel);
    source.status ||= item.connectionStatus;
    if (!item.authorized) continue;
    source.records.add(item.nativeId || item.id);
    if (item.occurredAt && (!source.lastAt || item.occurredAt > source.lastAt)) source.lastAt = item.occurredAt;
    if (accountById.has(item.senderIdentityId)) source.accounts.add(item.senderIdentityId);
  }
  for (const attr of attrs) {
    const prefix = 'feishu_directory:';
    if (!attr.source?.startsWith(prefix) || !accountById.has(attr.identity_id)) continue;
    const id = attr.source.slice(prefix.length);
    if (id) sourceFor(id, '飞书通讯录', 'feishu').accounts.add(attr.identity_id);
  }

  const states = { active: '正常', paused: '同步已暂停', revoked: '已撤权', error: '需检查' };
  const coverage = { complete: '完整', partial: '部分', gap: '有缺口', pending: '待同步' };
  frag.appendChild(el('section', { class: 'contact-record-section', 'aria-label': '来源与身份' },
    el('h3', { text: '来源与身份' }),
    sources.size ? el('div', { class: 'contact-record-sources' }, [...sources.values()].map((source) =>
      el('article', { class: 'contact-record-source' },
        el('h4', { text: source.label }),
        recordFields([
          ['渠道', CHANNEL_LABELS[source.channel] || source.channel],
          ['连接状态', states[source.status]],
          ['同步覆盖', coverage[source.coverage]],
          ['最近同步', source.lastSyncedAt ? formatLocalTime(source.lastSyncedAt) : null],
          ['最近沟通', source.lastAt ? formatLocalTime(source.lastAt) : null],
          ['沟通记录', source.status === 'revoked' ? null : String(source.records.size)],
        ].filter(([, value]) => value)),
      ),
    )) : null,
    identities.length ? el('div', { class: 'contact-record-sources' }, identities.map((identity) => {
      const channel = CHANNEL_LABELS[identity.channel] || identity.channel || '渠道';
      const label = identity.channel === 'feishu' && identity.native_id?.startsWith('ou_')
        ? 'Open ID' : identity.channel === 'email' ? '邮箱地址' : '账号 ID';
      const fields = new Map();
      function remember(key, value) {
        if (!value) return;
        if (!fields.has(key)) fields.set(key, new Set());
        fields.get(key).add(value);
      }
      remember(label, identity.native_id);
      remember('来源姓名', identity.display_name === identity.native_id ? '' : identity.display_name);
      for (const attr of attrs) {
        if (attr.identity_id !== identity.id || !Object.hasOwn(CONTACT_RECORD_FIELDS, attr.type)) continue;
        const raw = attr.raw_value ?? attr.norm_value;
        const value = CONTACT_BIRTH_FIELDS.includes(attr.type) ? formatBirthMonth(raw) : raw;
        const fieldLabel = CONTACT_RECORD_FIELDS[attr.type];
        if (fieldLabel === '公司' && value === company && attr.authority !== 'inferred') continue;
        if (fieldLabel === '职位' && value === jobTitle && attr.authority !== 'inferred') continue;
        if (value) remember(fieldLabel, attr.authority === 'inferred' ? `${value}（推断）` : value);
      }
      const sourceNames = [...sources.values()].filter((source) => source.accounts.has(identity.id)).map((source) => source.label);
      if (sourceNames.length) remember('关联来源', [...new Set(sourceNames)].join('、'));
      return el('article', { class: 'contact-record-source' },
        el('h4', { text: `${channel}身份` }),
        recordFields([...fields].map(([key, values]) => [key, [...values].join('、')])),
      );
    })) : null,
    !sources.size && !identities.length ? el('p', { class: 'gov-meta', text: '暂无关联来源。' }) : null,
  ));
  body.appendChild(frag);
}

export function renderPersonDetail(data, {
  openContactRecord,
  switchScreen,
  loadBrief,
  renderContactListFn,
  loadPersonDetail,
  openWorkItemEvidence,
  openCalendarModal,
}) {
  $('contact-layout')?.classList.remove('is-empty');
  const detailBody = $('contact-detail-body');
  const followup = $('contact-followup');
  clearNode(detailBody);
  clearNode(followup);

  const person = data.person || {};
  const timeline = data.timeline || [];
  const projects = data.projects || [];
  const workItems = data.workItems || [];
  const relatedPeople = data.relatedPeople || [];
  const sourceNotices = data.sourceNotices || [];

  const identities = person.identities || [];
  const emailIdent = identities.find((identity) => identity.channel === 'email');
  const channelLabels = [...new Set(identities.map((identity) => CHANNEL_LABELS[identity.channel] || identity.channel))]
    .filter(Boolean).join(' · ');

  const detailFrag = document.createDocumentFragment();
  detailFrag.appendChild(
    el(
      'div',
      { class: 'contact-profile' },
      el(
        'div',
        { class: 'contact-profile-main' },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el(
          'div',
          {},
          el('h2', { text: person.display_name || '未命名联系人' }),
          el(
            'div',
            { class: 'contact-profile-meta' },
            person.company ? el('span', { text: person.company }) : null,
            emailIdent ? el('span', { text: emailIdent.native_id }) : null,
            channelLabels ? el('span', { text: channelLabels }) : null,
          ),
        ),
      ),
      el('div', { class: 'source-actions contact-profile-actions' },
        el('button', {
          type: 'button',
          class: 'btn-secondary btn-sm',
          id: 'contact-record-open',
          text: '查看资料',
          onClick: () => openContactRecord(person.id, { data }),
        }),
        el('span', {
          class: `status-badge ${workItems.some((w) => w.status === 'published' || w.status === 'pending_verification') ? 'tone-priority' : 'tone-neutral'}`,
          text: workItems.length > 0 ? `${workItems.length} 条关联事项` : '无待办事项',
        }),
      ),
    ),
  );

  // Associations
  detailFrag.appendChild(
    el(
      'div',
      { class: 'contact-associations' },
      el(
        'div',
        {},
        el('h3', { text: '关联项目' }),
        el(
          'div',
          { class: 'chip-list' },
          projects.length
            ? projects.map((pr) =>
                el(
                  'button',
                  {
                    type: 'button',
                    class: 'association-chip is-project',
                    onClick: () => {
                      state.brief.groupBy = 'project';
                      state.brief.q = pr.name;
                      $('brief-search-input').value = pr.name;
                      $('brief-search-clear').hidden = false;
                      switchScreen('brief');
                      loadBrief();
                    },
                  },
                  svgIcon('i-project', 12, 12),
                  el('span', { text: pr.name }),
                ),
              )
            : el('span', { class: 'gov-meta', text: '暂无关联项目' }),
        ),
      ),
      el(
        'div',
        {},
        el('h3', { text: '相关联系人' }),
        el(
          'div',
          { class: 'chip-list' },
          relatedPeople.length
            ? relatedPeople.map((rp) =>
                el(
                  'button',
                  {
                    type: 'button',
                    class: 'association-chip is-person',
                    onClick: () => {
                      state.relationships.selectedPersonId = rp.id;
                      renderContactListFn();
                      loadPersonDetail(rp.id);
                    },
                  },
                  svgIcon('i-people', 12, 12),
                  el('span', { text: rp.displayName }),
                ),
              )
            : el('span', { class: 'gov-meta', text: '暂无同项目/同公司联系人' }),
        ),
      ),
    ),
  );

  // Source Notices (missing / unauthorized / coverage gap)
  if (sourceNotices.length > 0) {
    const noticeBox = el('div', { class: 'contact-notices' });
    for (const notice of sourceNotices) {
      const isErr = notice.type === 'unauthorized';
      noticeBox.appendChild(
        el(
          'div',
          { class: `inline-alert ${isErr ? 'inline-alert-error' : 'inline-alert-warn'}` },
          el('span', { text: notice.message }),
        ),
      );
    }
    detailFrag.appendChild(noticeBox);
  }

  // Reverse-Chronological Timeline
  const timelineWrap = el('div', { class: 'contact-timeline', 'aria-label': '跨渠道沟通时间线' });
  if (timeline.length === 0) {
    timelineWrap.appendChild(el('p', { class: 'gov-meta', text: '暂无该联系人的沟通记录。' }));
  } else {
    const tlFrag = document.createDocumentFragment();
    for (const entry of timeline) {
      const restricted = entry.availability === 'unauthorized' || !entry.authorized;
      const missing = entry.availability === 'missing';
      const chLabel = CHANNEL_LABELS[entry.channel] || entry.channel;

      tlFrag.appendChild(
        el(
          'article',
          {
            class: `timeline-item${restricted ? ' is-restricted' : ''}${missing ? ' is-missing' : ''}`,
          },
          el('span', { class: 'timeline-channel-badge', text: chLabel.slice(0, 2) }),
          el(
            'div',
            { class: 'timeline-body' },
            el(
              'div',
              { class: 'timeline-meta' },
              el('b', { text: entry.subject || entry.conversationName || `${entry.sourceName} · ${chLabel}` }),
              el('time', {
                datetime: entry.occurredAt,
                title: entry.occurredAt,
                text: formatLocalTime(entry.occurredAt),
              }),
            ),
            restricted || missing
              ? el('p', { class: 'timeline-notice-text', text: entry.availabilityNotice || '来源受限或缺失' })
              : entry.summary
                ? el('p', {
                    class: 'timeline-summary',
                    text: entry.channel === 'feishu' ? normalizeSourceDisplayText(entry.summary) : entry.summary,
                  })
                : null,
            entry.attachmentNotice
              ? el('p', { class: 'gov-meta', style: 'margin-top:4px;', text: entry.attachmentNotice })
              : null,
            el(
              'div',
              { class: 'timeline-footer' },
              el('span', { class: 'gov-meta', text: `来源：${entry.sourceName}` }),
              entry.availabilityNotice && !restricted && !missing
                ? el('span', { class: 'gov-meta', text: entry.availabilityNotice })
                : null,
              entry.canOpenOriginal && safeHttpUrl(entry.externalUrl)
                ? el('a', {
                    class: 'timeline-link-btn',
                    href: safeHttpUrl(entry.externalUrl),
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: '查看原文',
                  })
                : null,
              (entry.relatedWorkItems || []).map((wi) =>
                el('button', {
                  type: 'button',
                  class: 'timeline-link-btn',
                  text: `判断依据: ${wi.title}`,
                  onClick: () => openWorkItemEvidence(wi.id, 'relationships'),
                }),
              ),
            ),
          ),
        ),
      );
    }
    timelineWrap.appendChild(tlFrag);
  }
  detailFrag.appendChild(timelineWrap);
  detailBody.appendChild(detailFrag);

  // Follow-up Next Step Column
  const followupFrag = document.createDocumentFragment();
  const primaryWi =
    workItems.find((w) => w.status === 'published' || w.status === 'pending_verification') ||
    workItems[0] ||
    null;
  const cand = primaryWi?.candidate || {};
  const reasons = [
    ...(cand.conflictNotes || []),
    ...(cand.unknowns || []),
    ...(cand.strategy ? [cand.strategy] : []),
  ];

  followupFrag.appendChild(
    el(
      'div',
      { class: 'followup-header' },
      el('span', { class: 'followup-label' }, el('i'), el('span', { text: '下一步建议' })),
      primaryWi
        ? el(
            'button',
            {
              type: 'button',
              class: 'btn-secondary btn-sm icon-label',
              onClick: () => openCalendarModal(primaryWi, person),
            },
            svgIcon('i-calendar', 13, 13),
            el('span', { text: '加入日历' }),
          )
        : null,
    ),
  );

  if (primaryWi) {
    followupFrag.appendChild(el('h3', { text: cand.recommendation || primaryWi.title }));
    followupFrag.appendChild(el('p', { text: cand.nextStep || primaryWi.summary }));
    if (cand.suggestedFollowupTime || cand.customerDeadline) {
      followupFrag.appendChild(
        el('p', {
          class: 'gov-meta tabular-nums',
          text: [
            cand.suggestedFollowupTime ? `建议时间：${cand.suggestedFollowupTime}` : null,
            cand.customerDeadline ? `对方期限：${cand.customerDeadline}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
        }),
      );
    }
    if (reasons.length > 0) {
      followupFrag.appendChild(
        el(
          'div',
          { class: 'followup-reasons' },
          el('h4', { text: '判断理由与待核实项' }),
          el('ul', {}, reasons.map((r) => el('li', { text: r }))),
        ),
      );
    }
    followupFrag.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: 'btn-primary btn-sm',
          text: '查看判断依据',
          onClick: () => openWorkItemEvidence(primaryWi.id, 'relationships'),
        },
      ),
    );
  } else {
    followupFrag.appendChild(el('h3', { text: '暂无待处理跟进建议' }));
    followupFrag.appendChild(el('p', { text: '该联系人当前没有未完成的简报事项，如有新沟通将在下次同步后自动分析。' }));
  }
  followup.appendChild(followupFrag);
}
