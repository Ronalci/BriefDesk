import { normalizeSourceDisplayText } from './source-display.mjs';
import {
  $,
  clearNode,
  createJianIllustration,
  el,
  formatLocalTime,
  initialsOf,
  safeHttpUrl,
  showToast,
  svgIcon,
} from './dom.mjs';
import {
  BALL_IN_COURT_LABELS,
  CHANNEL_LABELS,
  CONTACT_TIER_LIST,
  CONTACT_TIER_META,
  PARTICIPANT_ROLE_LABELS,
  RELATION_ACTION_OPTIONS,
  WORK_ITEM_STATUS,
  state,
} from './state.mjs';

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

function tierBadge(tier, { compact = true } = {}) {
  const code = CONTACT_TIER_LIST.includes(tier) ? tier : 'B';
  const meta = CONTACT_TIER_META[code];
  return el('span', {
    class: `tier-badge ${meta.tone}${compact ? ' is-compact' : ''}`,
    title: `联系人优先级 ${meta.title}`,
    text: meta.label,
  });
}

function buildTierSegmentedControl(currentTier, { onSelect, ariaLabel = '调整联系人优先级' }) {
  const activeTier = CONTACT_TIER_LIST.includes(currentTier) ? currentTier : 'B';
  const wrap = el('div', { class: 'tier-segmented', role: 'group', 'aria-label': ariaLabel });
  for (const code of CONTACT_TIER_LIST) {
    const isSelected = code === activeTier;
    const btn = el('button', {
      type: 'button',
      class: `tier-seg-btn ${CONTACT_TIER_META[code].tone}${isSelected ? ' active' : ''}`,
      'aria-pressed': String(isSelected),
      dataset: { tier: code },
      text: code,
      title: `设为 ${code} 级`,
      onClick: async (e) => {
        e.stopPropagation();
        if (code === activeTier) return;
        for (const b of wrap.querySelectorAll('button')) b.disabled = true;
        try {
          await onSelect(code);
        } finally {
          for (const b of wrap.querySelectorAll('button')) b.disabled = false;
        }
      },
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

const CONTACT_TIER_RANK = { S: 0, A: 1, B: 2, C: 3 };

function tierRankOfPerson(person) {
  const t = CONTACT_TIER_LIST.includes(person?.tier) ? person.tier : 'B';
  return CONTACT_TIER_RANK[t] ?? 2;
}

function compareByNameInitial(a, b) {
  const nameA = String(a?.display_name || a?.id || '').trim();
  const nameB = String(b?.display_name || b?.id || '').trim();
  return nameA.localeCompare(nameB, 'zh-Hans-CN', { sensitivity: 'base', numeric: true });
}

export function sortContactsList(people, sortMode = 'priority') {
  const mode = sortMode === 'recent' ? 'recent' : 'priority';
  return [...(people || [])].sort((a, b) => {
    if (mode === 'recent') {
      const tsA = a?.lastSeenAt ? Date.parse(a.lastSeenAt) || 0 : 0;
      const tsB = b?.lastSeenAt ? Date.parse(b.lastSeenAt) || 0 : 0;
      if (tsB !== tsA) return tsB - tsA;
    }
    const rankDiff = tierRankOfPerson(a) - tierRankOfPerson(b);
    if (rankDiff !== 0) return rankDiff;
    return compareByNameInitial(a, b);
  });
}

function getFilteredPeople() {
  const all = state.relationships.people || [];
  const tierFilter = state.relationships.tierFilter || '';
  const q = String(state.relationships.searchQuery || '').trim().toLowerCase();
  const filtered = all.filter((person) => {
    if (tierFilter && (person.tier || 'B') !== tierFilter) return false;
    if (!q) return true;
    const hay = [
      person.display_name,
      person.company,
      person.jobTitle,
      person.department,
      ...(person.identities || []).map((i) => i.native_id),
      ...(person.projects || []).map((p) => p.name),
    ].filter(Boolean).join('\n').toLowerCase();
    return hay.includes(q);
  });
  return sortContactsList(filtered, state.relationships.sort);
}

function primaryEmailOf(person) {
  const emailIdent = (person.identities || []).find((i) => i.channel === 'email');
  return emailIdent?.native_id || '';
}

function syncContactsToolbarUi(filteredCount) {
  const all = state.relationships.people || [];
  const counts = { '': all.length, S: 0, A: 0, B: 0, C: 0 };
  for (const p of all) {
    const t = CONTACT_TIER_LIST.includes(p.tier) ? p.tier : 'B';
    counts[t] = (counts[t] || 0) + 1;
  }

  const tierFilter = state.relationships.tierFilter || '';
  const tierSelect = $('contact-tier-select');
  if (tierSelect) {
    const labels = {
      '': `全部 (${counts[''] || 0})`,
      S: `S 级 (${counts.S || 0})`,
      A: `A 级 (${counts.A || 0})`,
      B: `B 级 (${counts.B || 0})`,
      C: `C 级 (${counts.C || 0})`,
    };
    for (const opt of tierSelect.options) {
      if (Object.hasOwn(labels, opt.value)) opt.textContent = labels[opt.value];
    }
    tierSelect.value = tierFilter;
  }

  const sortMode = state.relationships.sort === 'recent' ? 'recent' : 'priority';
  const sortSelect = $('contact-sort-select');
  if (sortSelect) sortSelect.value = sortMode;

  const viewMode = state.relationships.viewMode === 'split' ? 'split' : 'directory';

  const countEl = $('contact-list-count');
  if (countEl) countEl.textContent = String(filteredCount);

  const dirBackBtn = $('contact-directory-back-btn');
  if (dirBackBtn) {
    dirBackBtn.hidden = viewMode !== 'split';
  }
  const mobileBackLabel = $('contact-mobile-back-label');
  if (mobileBackLabel) {
    mobileBackLabel.textContent = '返回列表';
  }

  const dirWrap = $('contact-directory-view');
  const splitLayout = $('contact-layout');
  if (dirWrap) dirWrap.hidden = viewMode !== 'directory';
  if (splitLayout) splitLayout.hidden = viewMode === 'directory';
}

function renderStructuredRelationCard({
  person,
  relationGraph,
  apiFetch,
  onSelectPeer,
  onRefresh,
}) {
  const rg = relationGraph || {};
  const managers = rg.managers || [];
  const directReports = rg.directReports || [];
  const assistants = rg.assistants || [];
  const assistsPeople = rg.assistsPeople || [];
  const introducedBy = rg.introducedBy || [];
  const introducedPeople = rg.introducedPeople || [];
  const partners = rg.partners || [];
  const suggested = rg.suggestedRelations || [];
  const currentColleagues = rg.currentColleagues || [];
  const alumni = rg.alumni || [];
  const projectPeers = rg.projectPeers || [];

  const relLabel = (type, dir) => {
    if (type === 'reports_to') return dir === 'outgoing' ? '上级' : '下属';
    if (type === 'assistant_of') return dir === 'incoming' ? '助理 / 代发' : '协助对象';
    if (type === 'introduced_by') return dir === 'outgoing' ? '引荐人' : '引荐过';
    return '合作伙伴';
  };

  const makePersonNode = (peer, { subText = '', relationId = null, canDelete = false } = {}) => {
    const row = el('div', { class: 'rel-node-chip' });
    const jumpBtn = el('button', {
      type: 'button',
      class: 'rel-node-btn',
      onClick: () => onSelectPeer?.(peer.personId || peer.id),
    },
    tierBadge(peer.tier),
    el('span', { class: 'rel-node-copy' },
      el('span', { class: 'rel-node-name', text: peer.displayName || '未命名' }),
      subText ? el('span', { class: 'rel-node-meta', text: subText }) : null));
    row.appendChild(jumpBtn);

    if (canDelete && relationId && apiFetch) {
      row.appendChild(el('button', {
        type: 'button',
        class: 'rel-node-remove',
        title: '移除此关系',
        'aria-label': `移除与${peer.displayName || ''}的关系`,
        text: '×',
        onClick: async (e) => {
          e.stopPropagation();
          e.currentTarget.disabled = true;
          try {
            await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/relations/${encodeURIComponent(relationId)}`, {
              method: 'DELETE',
            });
            showToast('已移除关系');
            await onRefresh?.();
          } catch (err) {
            if (err.status !== 401) showToast(`移除失败：${err.message}`, { error: true });
          }
        },
      }));
    }
    return row;
  };

  const card = el('section', { class: 'rel-graph-card', 'aria-label': '关系网络' });

  const otherPeople = (state.relationships.people || []).filter((p) => p.id !== person.id);
  const formPanel = el('div', { class: 'rel-add-form-panel', hidden: true });

  const toggleBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-sm',
    text: '+ 添加关系',
    'aria-expanded': 'false',
    onClick: () => {
      const nextOpen = formPanel.hidden;
      formPanel.hidden = !nextOpen;
      toggleBtn.setAttribute('aria-expanded', String(nextOpen));
      toggleBtn.textContent = nextOpen ? '收起表单' : '+ 添加关系';
    },
  });

  card.appendChild(el('div', { class: 'rel-graph-head' },
    el('div', {},
      el('h3', { text: '关系网络' }),
      el('p', { class: 'gov-meta', text: '上下级、引荐人脉与共事经历' }),
    ),
    apiFetch && otherPeople.length > 0 ? toggleBtn : null,
  ));

  if (apiFetch && otherPeople.length > 0) {
    const peerSelect = el('select', { class: 'compact-select', 'aria-label': '选择关联联系人' },
      el('option', { value: '', text: '选择联系人…' }),
      ...otherPeople.map((p) => el('option', { value: p.id, text: `[${p.tier || 'B'}] ${p.display_name}` })),
    );
    const relTypeSelect = el('select', { class: 'compact-select', 'aria-label': '选择关系类型' },
      ...RELATION_ACTION_OPTIONS.map((opt) => el('option', { value: opt.key, text: opt.label })),
    );
    const noteInput = el('input', {
      type: 'text',
      class: 'compact-input',
      placeholder: '备注（可选，例如 2025 峰会引荐）',
      'aria-label': '关系备注',
      maxLength: 200,
    });
    const saveRelBtn = el('button', {
      type: 'button',
      class: 'btn-primary btn-sm',
      text: '保存关系',
      onClick: async () => {
        const targetId = peerSelect.value;
        if (!targetId) {
          showToast('请选择要关联的联系人', { error: true });
          return;
        }
        const opt = RELATION_ACTION_OPTIONS.find((o) => o.key === relTypeSelect.value) || RELATION_ACTION_OPTIONS[0];
        saveRelBtn.disabled = true;
        try {
          await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/relations`, {
            method: 'POST',
            body: JSON.stringify({
              targetPersonId: targetId,
              relationType: opt.relationType,
              direction: opt.direction,
              note: noteInput.value.trim(),
            }),
          });
          formPanel.hidden = true;
          showToast('已保存联系人关系');
          await onRefresh?.();
        } catch (err) {
          if (err.status !== 401) showToast(`保存关系失败：${err.message}`, { error: true });
        } finally {
          saveRelBtn.disabled = false;
        }
      },
    });
    formPanel.appendChild(el('div', { class: 'rel-add-form-grid' },
      el('label', {}, el('span', { text: '关联联系人' }), peerSelect),
      el('label', {}, el('span', { text: '关系类型' }), relTypeSelect),
      el('label', { class: 'rel-add-note-field' }, el('span', { text: '关系备注' }), noteInput),
      el('div', { class: 'rel-add-actions' }, saveRelBtn),
    ));
    card.appendChild(formPanel);
  }

  // Pending R4 / rule-suggested relations
  if (suggested.length > 0 && apiFetch) {
    const sugWrap = el('div', { class: 'rel-suggested-box' });
    for (const s of suggested) {
      const decide = async (nextStatus) => {
        try {
          await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/relations/${encodeURIComponent(s.relationId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: nextStatus }),
          });
          showToast(nextStatus === 'confirmed' ? '已确认关系' : '已忽略该关系建议');
          await onRefresh?.();
        } catch (err) {
          if (err.status !== 401) showToast(`操作失败：${err.message}`, { error: true });
        }
      };
      sugWrap.appendChild(el('div', { class: 'rel-suggested-row' },
        el('span', { class: 'gov-meta', text: `待确认：${s.displayName}（${relLabel(s.relationType, s.direction)}${s.note ? ` · ${s.note}` : ''}）` }),
        el('div', { class: 'rel-suggested-actions' },
          el('button', { type: 'button', class: 'btn-primary btn-xs', text: '确认', onClick: () => decide('confirmed') }),
          el('button', { type: 'button', class: 'btn-ghost btn-xs', text: '忽略', onClick: () => decide('rejected') }),
        ),
      ));
    }
    card.appendChild(sugWrap);
  }

  const grid = el('div', { class: 'rel-groups-grid' });

  // Group 1: 上下级与助理
  const orgGroup = el('div', { class: 'rel-group' },
    el('h4', { class: 'rel-group-title', text: '上下级与助理' }),
  );
  const hasOrg = managers.length || directReports.length || assistants.length || assistsPeople.length;
  if (hasOrg) {
    if (managers.length) {
      orgGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '上级' }),
        el('div', { class: 'rel-chip-row' }, ...managers.map((m) =>
          makePersonNode(m, { subText: m.title || m.note, relationId: m.relationId, canDelete: true }))),
      ));
    }
    orgGroup.appendChild(el('div', { class: 'rel-subrow is-self-anchor' },
      el('span', { class: 'rel-sublabel', text: '本人' }),
      el('div', { class: 'rel-chip-row' },
        el('span', { class: 'rel-anchor-pill' }, tierBadge(person.tier), el('b', { text: person.display_name || '本人' }))),
    ));
    if (directReports.length) {
      orgGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '下属' }),
        el('div', { class: 'rel-chip-row' }, ...directReports.map((d) =>
          makePersonNode(d, { subText: d.title || d.note, relationId: d.relationId, canDelete: true }))),
      ));
    }
    if (assistants.length) {
      orgGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '助理' }),
        el('div', { class: 'rel-chip-row' }, ...assistants.map((a) =>
          makePersonNode(a, { subText: a.note || '助理 / 代发邮件', relationId: a.relationId, canDelete: true }))),
      ));
    }
    if (assistsPeople.length) {
      orgGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '协助' }),
        el('div', { class: 'rel-chip-row' }, ...assistsPeople.map((a) =>
          makePersonNode(a, { subText: a.title || a.note, relationId: a.relationId, canDelete: true }))),
      ));
    }
  } else {
    orgGroup.appendChild(el('p', { class: 'gov-meta', text: '暂无上下级或助理记录' }));
  }
  grid.appendChild(orgGroup);

  // Group 2: 引荐与合作
  const introGroup = el('div', { class: 'rel-group' },
    el('h4', { class: 'rel-group-title', text: '引荐与合作' }),
  );
  const hasIntro = introducedBy.length || introducedPeople.length || partners.length;
  if (hasIntro) {
    for (const intro of introducedBy) {
      const pathText = (intro.introPath || []).length > 0
        ? `${intro.introPath.map((u) => u.displayName).join(' → ')} → ${intro.displayName} → ${person.display_name}`
        : '';
      introGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '引荐人' }),
        el('div', { class: 'rel-chip-row' },
          makePersonNode(intro, { subText: intro.note || intro.company || '', relationId: intro.relationId, canDelete: true }),
          pathText ? el('span', { class: 'rel-chain-path', text: `引荐路径：${pathText}` }) : null),
      ));
    }
    if (introducedPeople.length) {
      introGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '引荐过' }),
        el('div', { class: 'rel-chip-row' }, ...introducedPeople.map((p) =>
          makePersonNode(p, { subText: p.note || p.company || '', relationId: p.relationId, canDelete: true }))),
      ));
    }
    if (partners.length) {
      introGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '合作伙伴' }),
        el('div', { class: 'rel-chip-row' }, ...partners.map((p) =>
          makePersonNode(p, { subText: p.note || p.company || '', relationId: p.relationId, canDelete: true }))),
      ));
    }
  } else {
    introGroup.appendChild(el('p', { class: 'gov-meta', text: '暂无引荐或合作记录' }));
  }
  grid.appendChild(introGroup);

  // Group 3: 同事与共事
  const peerGroup = el('div', { class: 'rel-group' },
    el('h4', { class: 'rel-group-title', text: '同事与共事' }),
  );
  const hasPeers = currentColleagues.length || alumni.length || projectPeers.length;
  if (hasPeers) {
    if (currentColleagues.length) {
      peerGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '现同事' }),
        el('div', { class: 'rel-chip-row' }, ...currentColleagues.map((c) =>
          makePersonNode(c, { subText: c.title || c.company || '' }))),
      ));
    }
    if (alumni.length) {
      peerGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '前同事' }),
        el('div', { class: 'rel-chip-row' }, ...alumni.map((a) => {
          const stint = [a.company, a.peerPeriod].filter(Boolean).join(' · ');
          return makePersonNode(a, { subText: stint });
        })),
      ));
    }
    if (projectPeers.length) {
      peerGroup.appendChild(el('div', { class: 'rel-subrow' },
        el('span', { class: 'rel-sublabel', text: '同项目' }),
        el('div', { class: 'rel-chip-row' }, ...projectPeers.map((pp) =>
          makePersonNode(pp, { subText: (pp.sharedProjects || []).map((sp) => sp.name).join('、') }))),
      ));
    }
  } else {
    peerGroup.appendChild(el('p', { class: 'gov-meta', text: '暂无同公司同事或共同项目联系人' }));
  }
  grid.appendChild(peerGroup);

  card.appendChild(grid);
  return card;
}

function renderProfileAndCareerSections({
  data,
  apiFetch,
  onRefresh,
  includeRelations = false,
  onSelectPeer = null,
}) {
  const { person, timeline = [], relationGraph = person.relationGraph || {} } = data;
  const profile = person.profile || {};
  const identities = person.identities || [];
  const attrs = person.attrs || [];
  const affiliations = person.affiliations || [];
  const connectionById = new Map(state.governance.connections.map((connection) => [connection.id, connection]));
  const accountById = new Map(identities.map((identity) => [identity.id, identity]));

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
  const currentAff = affiliations.find((entry) => entry.current) || null;
  const department = profile.department || currentAff?.department || '';
  const birthMonth = formatBirthMonth(profile.birthMonth) || valuesFor(CONTACT_BIRTH_FIELDS, formatBirthMonth);
  const email = profile.email || valuesFor(['email']) ||
    [...new Set(identities.filter((identity) => identity.channel === 'email').map((identity) => identity.native_id).filter(Boolean))].join('、');
  const jobTitle = profile.jobTitle || currentAff?.title || valuesFor(['title', 'job_title']);
  const effectiveTier = person.tier || 'B';
  const baseFields = [
    ['联系人优先级', `${effectiveTier} 级`],
    ['任职公司', company || '未记录'],
    ['部门', department || null],
    ['职位', jobTitle || '未记录'],
    ['城市', profile.city || null],
    ['出生年月', birthMonth || null],
    ['邮箱', email],
    ['电话', profile.phone || valuesFor(['phone', 'mobile'])],
    ['关联公司', person.company && person.company !== company ? person.company : null],
    ['备注', profile.notes],
  ].filter(([, value]) => value);

  const frag = document.createDocumentFragment();
  const knownOrgs = state.catalog?.organizations || [];
  if (knownOrgs.length > 0) {
    frag.appendChild(el('datalist', { id: 'known-organizations-datalist' },
      ...knownOrgs.map((org) => el('option', { value: org.name }))));
  }

  // Basic Profile Section (form renders full-width BELOW header!)
  const basicSection = el('section', { class: 'contact-card-section', 'aria-label': '基本资料' });
  const editPanel = el('div', { class: 'inline-form-panel', hidden: true });
  const editToggleBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-sm',
    text: '编辑资料',
    'aria-expanded': 'false',
    onClick: () => {
      const next = editPanel.hidden;
      editPanel.hidden = !next;
      editToggleBtn.setAttribute('aria-expanded', String(next));
      editToggleBtn.textContent = next ? '取消编辑' : '编辑资料';
    },
  });
  basicSection.appendChild(el('div', { class: 'contact-section-head' },
    el('h3', { text: '基本资料' }),
    apiFetch ? editToggleBtn : null,
  ));

  if (apiFetch) {
    const makeField = (label, name, value = '', placeholder = '', extra = {}) => {
      const input = name === 'notes'
        ? el('textarea', { name, class: 'compact-textarea', placeholder, rows: 2 })
        : el('input', { type: 'text', name, class: 'compact-input', value: value || '', placeholder, ...extra });
      if (name === 'notes') input.value = value || '';
      return el('label', { class: name === 'notes' ? 'profile-field-wide' : '' },
        el('span', { text: label }),
        input,
      );
    };
    const form = el('form', {
      class: 'profile-edit-form',
      onSubmit: async (event) => {
        event.preventDefault();
        const fd = new FormData(form);
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;
        try {
          await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/profile`, {
            method: 'PUT',
            body: JSON.stringify({
              displayName: String(fd.get('displayName') || '').trim(),
              companyName: String(fd.get('companyName') || '').trim(),
              department: String(fd.get('department') || '').trim(),
              jobTitle: String(fd.get('jobTitle') || '').trim(),
              email: String(fd.get('email') || '').trim(),
              phone: String(fd.get('phone') || '').trim(),
              city: String(fd.get('city') || '').trim(),
              birthMonth: String(fd.get('birthMonth') || '').trim(),
              notes: String(fd.get('notes') || '').trim(),
            }),
          });
          editPanel.hidden = true;
          showToast('已保存联系人资料');
          await onRefresh?.();
        } catch (err) {
          if (err.status !== 401) showToast(`保存失败：${err.message}`, { error: true });
        } finally {
          if (submitBtn) submitBtn.disabled = false;
        }
      },
    },
    makeField('姓名', 'displayName', person.display_name, '联系人姓名'),
    makeField('任职公司', 'companyName', profile.companyName || company, '选择或输入公司名称', knownOrgs.length ? { list: 'known-organizations-datalist' } : {}),
    makeField('部门', 'department', department, '例如 Structured Finance'),
    makeField('职位', 'jobTitle', jobTitle, '例如 Managing Director'),
    makeField('邮箱', 'email', profile.email || email, 'name@company.com'),
    makeField('电话', 'phone', profile.phone, '+86 138...'),
    makeField('城市', 'city', profile.city, '例如 上海'),
    makeField('出生年月', 'birthMonth', profile.birthMonth, '例如 1988-05'),
    makeField('备注', 'notes', profile.notes, '沟通习惯、背景备忘等'),
    el('div', { class: 'profile-edit-actions' },
      el('button', { type: 'submit', class: 'btn-primary btn-sm', text: '保存资料' }),
      el('button', {
        type: 'button',
        class: 'btn-ghost btn-sm',
        text: '取消',
        onClick: () => {
          editPanel.hidden = true;
          editToggleBtn.setAttribute('aria-expanded', 'false');
          editToggleBtn.textContent = '编辑资料';
        },
      }),
    ));
    editPanel.appendChild(form);
    basicSection.appendChild(editPanel);
  }
  basicSection.appendChild(recordFields(baseFields));
  frag.appendChild(basicSection);

  // Career / Affiliations Section (form renders full-width BELOW header!)
  const affSection = el('section', { class: 'contact-card-section', 'aria-label': '职业履历' });
  const affPanel = el('div', { class: 'inline-form-panel', hidden: true });
  const affToggleBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-sm',
    text: '+ 新增履历',
    'aria-expanded': 'false',
    onClick: () => {
      const next = affPanel.hidden;
      affPanel.hidden = !next;
      affToggleBtn.setAttribute('aria-expanded', String(next));
      affToggleBtn.textContent = next ? '取消新增' : '+ 新增履历';
    },
  });
  affSection.appendChild(el('div', { class: 'contact-section-head' },
    el('h3', { text: '职业履历（现职 / 过往）' }),
    apiFetch ? affToggleBtn : null,
  ));
  if (apiFetch) {
    const affForm = el('form', {
      class: 'profile-edit-form',
      onSubmit: async (event) => {
        event.preventDefault();
        const fd = new FormData(affForm);
        const btn = affForm.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        try {
          await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/affiliations`, {
            method: 'POST',
            body: JSON.stringify({
              companyName: String(fd.get('companyName') || '').trim(),
              title: String(fd.get('title') || '').trim(),
              department: String(fd.get('department') || '').trim(),
              validFrom: String(fd.get('validFrom') || '').trim() || null,
              validTo: String(fd.get('validTo') || '').trim() || null,
              isPrimary: Boolean(fd.get('isPrimary')),
            }),
          });
          affPanel.hidden = true;
          showToast('已添加任职履历');
          await onRefresh?.();
        } catch (err) {
          if (err.status !== 401) showToast(`添加履历失败：${err.message}`, { error: true });
        } finally {
          if (btn) btn.disabled = false;
        }
      },
    },
    el('label', {}, el('span', { text: '公司 *' }), el('input', {
      type: 'text',
      name: 'companyName',
      class: 'compact-input',
      required: true,
      placeholder: '选择或输入公司名称',
      ...(knownOrgs.length ? { list: 'known-organizations-datalist' } : {}),
    })),
    el('label', {}, el('span', { text: '职位' }), el('input', { type: 'text', name: 'title', class: 'compact-input', placeholder: '例如 VP Finance' })),
    el('label', {}, el('span', { text: '部门' }), el('input', { type: 'text', name: 'department', class: 'compact-input', placeholder: '可选' })),
    el('label', {}, el('span', { text: '开始年月' }), el('input', { type: 'text', name: 'validFrom', class: 'compact-input', placeholder: 'YYYY-MM' })),
    el('label', {}, el('span', { text: '结束年月（留空为现职）' }), el('input', { type: 'text', name: 'validTo', class: 'compact-input', placeholder: 'YYYY-MM' })),
    el('label', { class: 'profile-checkbox-row' },
      el('input', { type: 'checkbox', name: 'isPrimary', value: '1' }),
      el('span', { text: '设为主任职经历' }),
    ),
    el('div', { class: 'profile-edit-actions' },
      el('button', { type: 'submit', class: 'btn-primary btn-sm', text: '保存履历' }),
      el('button', {
        type: 'button',
        class: 'btn-ghost btn-sm',
        text: '取消',
        onClick: () => {
          affPanel.hidden = true;
          affToggleBtn.setAttribute('aria-expanded', 'false');
          affToggleBtn.textContent = '+ 新增履历';
        },
      }),
    ));
    affPanel.appendChild(affForm);
    affSection.appendChild(affPanel);
  }
  if (affiliations.length > 0) {
    affSection.appendChild(el('ul', { class: 'contact-record-employment', 'aria-label': '任职记录' },
      affiliations.map((entry) => el('li', { class: entry.current ? 'is-current' : 'is-past' },
        el('div', { class: 'aff-row-main' },
          el('div', { class: 'aff-title-line' },
            el('strong', { text: entry.company }),
            el('span', { class: 'aff-status-pill', text: entry.current ? '现职' : '过往' }),
          ),
          el('span', { text: [
            entry.title,
            entry.department,
            entry.since || entry.until ? `${entry.since || '起始未记录'} 至 ${entry.until || '今'}` : null,
          ].filter(Boolean).join(' · ') }),
        ),
        apiFetch && entry.id ? el('div', { class: 'aff-row-actions' },
          entry.current ? el('button', {
            type: 'button',
            class: 'btn-ghost btn-xs',
            text: '设为过往',
            onClick: async () => {
              const ym = new Date().toISOString().slice(0, 7);
              try {
                await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/affiliations/${encodeURIComponent(entry.id)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ validTo: ym, isPrimary: false }),
                });
                showToast(`已将 ${entry.company} 标记为过往履历（至 ${ym}）`);
                await onRefresh?.();
              } catch (err) {
                if (err.status !== 401) showToast(`更新失败：${err.message}`, { error: true });
              }
            },
          }) : null,
          el('button', {
            type: 'button',
            class: 'btn-ghost btn-xs',
            text: '删除',
            onClick: async () => {
              try {
                await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/affiliations/${encodeURIComponent(entry.id)}`, {
                  method: 'DELETE',
                });
                showToast('已删除任职履历');
                await onRefresh?.();
              } catch (err) {
                if (err.status !== 401) showToast(`删除失败：${err.message}`, { error: true });
              }
            },
          }),
        ) : null,
      )),
    ));
  } else {
    affSection.appendChild(el('p', { class: 'gov-meta', text: '暂无任职履历，点击「+ 新增履历」可补充现职与过往公司，自动点亮前同事关系。' }));
  }
  frag.appendChild(affSection);

  if (includeRelations) {
    frag.appendChild(renderStructuredRelationCard({
      person,
      relationGraph,
      apiFetch,
      onSelectPeer,
      onRefresh,
    }));
  }

  // Sources & Identities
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
  frag.appendChild(el('section', { class: 'contact-card-section', 'aria-label': '来源与身份' },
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

  return frag;
}

export function renderContactDirectory({ apiFetch, onOpenPerson, onRefresh }) {
  const host = $('contact-directory-view');
  if (!host) return;
  clearNode(host);

  const people = getFilteredPeople();
  if (people.length === 0) {
    host.appendChild(el('div', { class: 'contacts-dir-empty' },
      el('p', { class: 'gov-meta', text: state.relationships.searchQuery || state.relationships.tierFilter ? '没有匹配的联系人，可清除筛选后重试。' : '暂无联系人数据。' }),
    ));
    return;
  }

  const tbody = el('tbody', {});
  for (const person of people) {
    const email = primaryEmailOf(person);
    const channels = (person.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ');
    const roleMeta = [person.jobTitle, person.company].filter(Boolean).join(' · ');
    const tr = el('tr', {
      class: 'contacts-dir-row',
      onClick: () => onOpenPerson(person.id),
    },
    el('td', { class: 'dir-col-person' },
      el('div', { class: 'dir-person-cell' },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el('div', { class: 'dir-person-copy' },
          el('div', { class: 'dir-person-name' },
            el('b', { text: person.display_name || person.id }),
            person.isSelf ? el('span', { class: 'status-badge tone-neutral', text: '本人' }) : null,
            person.pendingSuggestionsCount > 0
              ? el('span', { class: 'status-badge tone-gold', text: `待确认 ${person.pendingSuggestionsCount}` })
              : null,
          ),
          el('span', { class: 'dir-person-sub', text: [email, channels].filter(Boolean).join(' · ') || '已归档' }),
        ),
      ),
    ),
    el('td', { class: 'dir-col-tier', onClick: (e) => e.stopPropagation() },
      apiFetch
        ? buildTierSegmentedControl(person.tier, {
            ariaLabel: `调整 ${person.display_name} 优先级`,
            onSelect: async (nextTier) => {
              try {
                await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/tier`, {
                  method: 'PATCH',
                  body: JSON.stringify({ tier: nextTier }),
                });
                showToast(`已将 ${person.display_name} 优先级设为 ${nextTier} 级`);
                await onRefresh?.();
              } catch (err) {
                if (err.status !== 401) showToast(`调整优先级失败：${err.message}`, { error: true });
              }
            },
          })
        : tierBadge(person.tier),
    ),
    el('td', { class: 'dir-col-company' },
      roleMeta
        ? el('span', { class: 'dir-company-text', text: roleMeta })
        : el('span', { class: 'gov-meta', text: '—' }),
    ),
    el('td', { class: 'dir-col-projects' },
      (person.projects || []).length > 0
        ? el('div', { class: 'dir-proj-chips' },
            ...(person.projects || []).slice(0, 2).map((pr) =>
              el('span', { class: 'dir-proj-pill', text: pr.name })),
            person.projects.length > 2 ? el('span', { class: 'gov-meta', text: `+${person.projects.length - 2}` }) : null)
        : el('span', { class: 'gov-meta', text: '—' }),
    ),
    el('td', { class: 'dir-col-open' },
      person.openWorkItemCount > 0
        ? el('span', { class: 'status-badge tone-priority', text: `${person.openWorkItemCount} 项待跟进` })
        : el('span', { class: 'gov-meta', text: `${person.messageCount || 0} 条记录` }),
    ),
    el('td', { class: 'dir-col-time tabular-nums' },
      el('span', {
        class: 'gov-meta',
        text: person.lastSeenAt ? formatLocalTime(person.lastSeenAt) : '—',
      }),
    ));
    tbody.appendChild(tr);
  }

  const activeSort = state.relationships.sort === 'recent' ? 'recent' : 'priority';
  const makeSortTh = (label, sortKey, title) => {
    const isActive = activeSort === sortKey;
    return el('th', { class: isActive ? 'is-sorted' : '' },
      el('button', {
        type: 'button',
        class: `dir-sort-btn${isActive ? ' active' : ''}`,
        title,
        'aria-pressed': String(isActive),
        onClick: () => {
          state.relationships.sort = sortKey;
          renderContactList({ apiFetch, onSelectPerson: onOpenPerson, onRefresh });
        },
      },
      el('span', { text: label }),
      el('span', { class: 'dir-sort-indicator', 'aria-hidden': 'true', text: isActive ? '↓' : '↕' })),
    );
  };

  host.appendChild(el('div', { class: 'contacts-dir-table-scroll' },
    el('table', { class: 'contacts-dir-table', 'aria-label': '联系人列表' },
      el('thead', {},
        el('tr', {},
          el('th', { text: '联系人' }),
          makeSortTh('联系人优先级', 'priority', '按优先级从高到低、同级按首字母排序'),
          el('th', { text: '职位 / 公司' }),
          el('th', { text: '关联项目' }),
          el('th', { text: '跟进状态' }),
          makeSortTh('最近沟通', 'recent', '按最近联系时间从近到远排序'),
        ),
      ),
      tbody,
    ),
  ));
}

export function renderContactList({ apiFetch, onSelectPerson, onRefresh } = {}) {
  const container = $('contact-rows');
  const filtered = getFilteredPeople();
  syncContactsToolbarUi(filtered.length);

  if (state.relationships.viewMode !== 'split') {
    renderContactDirectory({
      apiFetch,
      onOpenPerson: (personId) => {
        state.relationships.selectedPersonId = personId;
        state.relationships.openedFromDirectory = true;
        state.relationships.viewMode = 'split';
        state.relationships.mobileDetailOpen = true;
        $('contact-layout')?.classList.add('is-detail-open');
        renderContactList({ apiFetch, onSelectPerson, onRefresh });
        onSelectPerson(personId);
      },
      onRefresh,
    });
  }

  clearNode(container);
  if (filtered.length === 0) {
    container.appendChild(
      el('p', {
        class: 'gov-meta',
        style: 'padding: 16px 10px;',
        text: state.relationships.searchQuery || state.relationships.tierFilter ? '没有匹配的联系人' : '暂无联系人数据',
      }),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const person of filtered) {
    const isActive = person.id === state.relationships.selectedPersonId;
    const roleLine = [person.jobTitle, person.company].filter(Boolean).join(' · ')
      || (person.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ')
      || '已归档';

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
            $('contact-layout')?.classList.add('is-detail-open');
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
          el('span', { class: 'contact-row-name-line' },
            el('b', { text: person.display_name || person.id }),
            tierBadge(person.tier),
          ),
          el('span', { class: 'contact-row-sub', text: roleLine }),
          el('span', { class: 'contact-row-foot' },
            person.openWorkItemCount > 0
              ? el('span', { class: 'contact-row-pending', text: `${person.openWorkItemCount} 项待跟进` })
              : el('span', { class: 'contact-row-dim', text: `${person.messageCount || 0} 条记录` }),
            person.lastSeenAt
              ? el('span', { class: 'contact-row-dim contact-row-time tabular-nums', text: formatLocalTime(person.lastSeenAt) })
              : null,
          ),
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
  if (followup) {
    clearNode(followup);
    followup.hidden = true;
  }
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

export function renderContactRecord(data, { apiFetch, onReloadRecord, onSelectPerson, onRefreshWorkspace } = {}) {
  const body = $('contact-record-body');
  clearNode(body);
  const { person } = data;
  const identities = person.identities || [];
  const channels = [...new Set(identities.map((identity) => CHANNEL_LABELS[identity.channel] || identity.channel).filter(Boolean))];
  const effectiveTier = person.tier || 'B';

  const frag = document.createDocumentFragment();
  frag.appendChild(el('header', { class: 'contact-record-header' },
    el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
    el('div', { class: 'contact-record-header-copy' },
      el('div', { class: 'contact-record-title-line' },
        el('h2', { text: person.display_name || '未命名联系人' }),
        tierBadge(effectiveTier, { compact: false }),
      ),
      channels.length ? el('p', { text: channels.join(' · ') }) : null,
    ),
    apiFetch ? buildTierSegmentedControl(effectiveTier, {
      ariaLabel: '修改联系人优先级',
      onSelect: async (nextTier) => {
        try {
          await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/tier`, {
            method: 'PATCH',
            body: JSON.stringify({ tier: nextTier }),
          });
          showToast(`已将 ${person.display_name} 优先级设为 ${nextTier} 级`);
          await Promise.all([onReloadRecord?.(person.id), onRefreshWorkspace?.()]);
        } catch (err) {
          if (err.status !== 401) showToast(`调整优先级失败：${err.message}`, { error: true });
        }
      },
    }) : null,
  ));

  frag.appendChild(renderProfileAndCareerSections({
    data,
    apiFetch,
    includeRelations: true,
    onSelectPeer: (peerId) => onSelectPerson?.(peerId),
    onRefresh: async () => {
      await Promise.all([onReloadRecord?.(person.id), onRefreshWorkspace?.()]);
    },
  }));
  body.appendChild(frag);
}

export function renderPersonDetail(data, {
  apiFetch,
  switchScreen,
  loadBrief,
  loadPeople,
  loadCatalog,
  renderContactListFn,
  loadPersonDetail,
  openWorkItemEvidence,
  openCalendarModal,
}) {
  $('contact-layout')?.classList.remove('is-empty');
  const detailBody = $('contact-detail-body');
  const followup = $('contact-followup');
  clearNode(detailBody);
  if (followup) {
    clearNode(followup);
    followup.hidden = true;
  }

  const person = data.person || {};
  const profile = person.profile || {};
  const timeline = data.timeline || [];
  const projects = data.projects || [];
  const workItems = data.workItems || [];
  const relationGraph = data.relationGraph || person.relationGraph || {};
  const sourceNotices = data.sourceNotices || [];

  const identities = person.identities || [];
  const emailIdent = identities.find((identity) => identity.channel === 'email');
  const channelLabels = [...new Set(identities.map((identity) => CHANNEL_LABELS[identity.channel] || identity.channel))]
    .filter(Boolean).join(' · ');
  const currentAff = (person.affiliations || []).find((a) => a.current) || null;
  const headlineParts = [
    profile.jobTitle || currentAff?.title,
    profile.companyName || person.company,
  ].filter(Boolean);
  const effectiveTier = person.tier || 'B';
  const activeTab = ['activity', 'network', 'profile'].includes(state.relationships.activeTab)
    ? state.relationships.activeTab
    : 'activity';

  if (state.relationships.selectedProjectPersonId !== person.id) {
    state.relationships.selectedProjectPersonId = person.id;
    state.relationships.selectedProjectId = '';
  }
  const activeProject = projects.find((pr) => pr.id === state.relationships.selectedProjectId) || null;
  const activeProjectId = activeProject?.id || '';
  const activeProjectName = activeProject?.name || '';

  const visibleWorkItems = activeProjectId
    ? workItems.filter((wi) => (wi.project_id || wi.projectId) === activeProjectId
        || (activeProjectName && (wi.project_name === activeProjectName || wi.projectName === activeProjectName)))
    : workItems;
  const visibleWorkItemIds = new Set(visibleWorkItems.map((wi) => wi.id));
  const visibleTimeline = activeProjectId
    ? timeline.filter((entry) => entry.projectId === activeProjectId
        || (activeProjectName && entry.projectName === activeProjectName)
        || (entry.relatedWorkItems || []).some((rw) => visibleWorkItemIds.has(rw.id)))
    : timeline;

  const rerenderDetail = () => renderPersonDetail(data, {
    apiFetch,
    switchScreen,
    loadBrief,
    loadPeople,
    loadCatalog,
    renderContactListFn,
    loadPersonDetail,
    openWorkItemEvidence,
    openCalendarModal,
  });

  const primaryWi =
    visibleWorkItems.find((w) => w.status === 'published' || w.status === 'pending_verification') ||
    visibleWorkItems[0] ||
    null;

  const relCount = (relationGraph.managers?.length || 0)
    + (relationGraph.directReports?.length || 0)
    + (relationGraph.assistants?.length || 0)
    + (relationGraph.assistsPeople?.length || 0)
    + (relationGraph.introducedBy?.length || 0)
    + (relationGraph.introducedPeople?.length || 0)
    + (relationGraph.partners?.length || 0)
    + (relationGraph.currentColleagues?.length || 0)
    + (relationGraph.alumni?.length || 0)
    + (relationGraph.suggestedRelations?.length || 0);

  const detailFrag = document.createDocumentFragment();

  // 1. Clean LinkedIn-style Profile Hero Card
  detailFrag.appendChild(
    el('header', { class: 'contact-hero-card' },
      el('div', { class: 'contact-hero-identity' },
        el('span', { class: 'avatar contact-hero-avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el('div', { class: 'contact-hero-copy' },
          el('div', { class: 'contact-profile-title-line' },
            el('h2', { text: person.display_name || '未命名联系人' }),
            tierBadge(effectiveTier, { compact: false }),
            person.isSelf ? el('span', { class: 'status-badge tone-neutral', text: '本人' }) : null,
          ),
          headlineParts.length ? el('p', { class: 'contact-hero-headline', text: headlineParts.join(' · ') }) : null,
          el('div', { class: 'contact-profile-meta' },
            emailIdent ? el('span', { text: emailIdent.native_id }) : null,
            profile.city ? el('span', { text: profile.city }) : null,
            channelLabels ? el('span', { text: channelLabels }) : null,
          ),
        ),
      ),
      el('div', { class: 'contact-hero-actions' },
        apiFetch ? buildTierSegmentedControl(effectiveTier, {
          ariaLabel: `调整 ${person.display_name || '联系人'} 优先级`,
          onSelect: async (nextTier) => {
            try {
              await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/tier`, {
                method: 'PATCH',
                body: JSON.stringify({ tier: nextTier }),
              });
              showToast(`已将 ${person.display_name} 优先级设为 ${nextTier} 级，简报优先级已同步更新`);
              await Promise.all([loadPeople?.({ preserveSelected: true }), loadBrief?.()]);
            } catch (err) {
              if (err.status !== 401) showToast(`调整优先级失败：${err.message}`, { error: true });
            }
          },
        }) : null,
        primaryWi
          ? el('button', {
              type: 'button',
              class: 'btn-secondary btn-sm icon-label',
              onClick: () => openCalendarModal(primaryWi, person),
            },
            svgIcon('i-calendar', 13, 13),
            el('span', { text: '加入日历' }))
          : null,
      ),
      (projects.length > 0 || apiFetch) ? (() => {
        const allProjects = state.catalog?.projects || [];
        const linkedIds = new Set(projects.map((pr) => pr.id));
        const unlinkedProjects = allProjects.filter((pr) => !linkedIds.has(pr.id));
        const addBar = el('div', { class: 'hero-project-add-bar', hidden: true });
        let addToggleBtn = null;

        if (apiFetch) {
          const projSelect = el('select', { class: 'compact-select', 'aria-label': '选择要关联的项目' },
            ...unlinkedProjects.map((pr) => el('option', { value: pr.id, text: pr.name })),
            el('option', { value: '__new__', text: '+ 新建项目…' }),
          );
          const newNameInput = el('input', {
            type: 'text',
            class: 'compact-input',
            placeholder: '输入新项目名称',
            'aria-label': '新项目名称',
            maxLength: 120,
            hidden: unlinkedProjects.length > 0,
          });
          projSelect.addEventListener('change', () => {
            newNameInput.hidden = projSelect.value !== '__new__';
            if (!newNameInput.hidden) newNameInput.focus();
          });
          const confirmAddBtn = el('button', {
            type: 'button',
            class: 'btn-primary btn-xs',
            text: '关联',
            onClick: async () => {
              const isNew = projSelect.value === '__new__';
              const projectName = isNew ? newNameInput.value.trim() : '';
              const projectId = isNew ? null : projSelect.value;
              if (isNew && !projectName) {
                showToast('请输入新项目名称', { error: true });
                newNameInput.focus();
                return;
              }
              confirmAddBtn.disabled = true;
              try {
                const res = await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/projects`, {
                  method: 'POST',
                  body: JSON.stringify(isNew ? { projectName } : { projectId }),
                });
                addBar.hidden = true;
                showToast(`已关联项目「${res.project.name}」`);
                await Promise.all([loadCatalog?.({ force: true }), loadPeople?.({ preserveSelected: true })]);
              } catch (err) {
                if (err.status !== 401) showToast(`关联项目失败：${err.message}`, { error: true });
              } finally {
                confirmAddBtn.disabled = false;
              }
            },
          });
          const cancelAddBtn = el('button', {
            type: 'button',
            class: 'btn-ghost btn-xs',
            text: '取消',
            onClick: () => {
              addBar.hidden = true;
              if (addToggleBtn) addToggleBtn.setAttribute('aria-expanded', 'false');
            },
          });
          addBar.append(projSelect, newNameInput, confirmAddBtn, cancelAddBtn);

          addToggleBtn = el('button', {
            type: 'button',
            class: 'hero-project-add-btn',
            text: '+ 关联项目',
            'aria-expanded': 'false',
            onClick: () => {
              const nextOpen = addBar.hidden;
              addBar.hidden = !nextOpen;
              addToggleBtn.setAttribute('aria-expanded', String(nextOpen));
              if (nextOpen && !newNameInput.hidden) newNameInput.focus();
            },
          });
        }

        return el('div', { class: 'contact-hero-projects', role: 'group', 'aria-label': '按项目筛选与管理' },
          el('span', { class: 'contact-hero-projects-label icon-label' },
            svgIcon('i-project', 12, 12),
            el('span', { text: '项目' })),
          el('div', { class: 'contact-hero-project-pills' },
            projects.length > 0 ? el('button', {
              type: 'button',
              class: `hero-project-pill${!activeProjectId ? ' active' : ''}`,
              'aria-pressed': String(!activeProjectId),
              text: '全部项目',
              onClick: () => {
                if (!state.relationships.selectedProjectId) return;
                state.relationships.selectedProjectId = '';
                rerenderDetail();
              },
            }) : null,
            ...projects.map((pr) => {
              const isActive = pr.id === activeProjectId;
              return el('span', { class: `hero-project-chip${isActive ? ' active' : ''}` },
                el('button', {
                  type: 'button',
                  class: 'hero-project-chip-main',
                  'aria-pressed': String(isActive),
                  title: isActive ? '再次点击恢复全部项目' : `仅查看 ${pr.name} 的事项与记录`,
                  text: pr.name,
                  onClick: () => {
                    state.relationships.selectedProjectId = isActive ? '' : pr.id;
                    state.relationships.activeTab = 'activity';
                    rerenderDetail();
                  },
                }),
                apiFetch ? el('button', {
                  type: 'button',
                  class: 'hero-project-remove',
                  title: `移除与 ${pr.name} 的关联`,
                  'aria-label': `移除项目 ${pr.name}`,
                  text: '×',
                  onClick: async (e) => {
                    e.stopPropagation();
                    e.currentTarget.disabled = true;
                    try {
                      await apiFetch(`/api/v1/people/${encodeURIComponent(person.id)}/projects/${encodeURIComponent(pr.id)}`, {
                        method: 'DELETE',
                      });
                      if (state.relationships.selectedProjectId === pr.id) {
                        state.relationships.selectedProjectId = '';
                      }
                      showToast(`已移除项目「${pr.name}」的关联`);
                      await Promise.all([loadPeople?.({ preserveSelected: true }), loadBrief?.()]);
                    } catch (err) {
                      if (err.status !== 401) showToast(`移除失败：${err.message}`, { error: true });
                    }
                  },
                }) : null,
              );
            }),
            addToggleBtn,
          ),
          activeProject ? el('button', {
            type: 'button',
            class: 'hero-project-brief-link',
            text: '在简报中查看 →',
            onClick: () => {
              state.brief.groupBy = 'project';
              state.brief.q = activeProject.name;
              $('brief-search-input').value = activeProject.name;
              $('brief-search-clear').hidden = false;
              switchScreen('brief');
              loadBrief();
            },
          }) : null,
          apiFetch ? addBar : null,
        );
      })() : null,
    ),
  );

  // 2. Compact Inline Next-Step Action Strip (replaces permanent 265px right rail!)
  if (primaryWi && (primaryWi.status === 'published' || primaryWi.status === 'pending_verification' || primaryWi.status === 'stale')) {
    const cand = primaryWi.candidate || {};
    const statusMeta = WORK_ITEM_STATUS[primaryWi.status] || { label: primaryWi.status, tone: 'tone-neutral' };
    detailFrag.appendChild(
      el('div', { class: 'contact-nextstep-strip', role: 'region', 'aria-label': '下一步跟进建议' },
        el('div', { class: 'contact-nextstep-copy' },
          el('div', { class: 'contact-nextstep-meta' },
            el('span', { class: 'followup-label' }, el('i'), el('span', { text: '下一步建议' })),
            el('span', { class: `status-badge ${statusMeta.tone}`, text: statusMeta.label }),
            primaryWi.ballInCourt === 'awaiting_me'
              ? el('span', { class: 'status-badge tone-priority', text: BALL_IN_COURT_LABELS.awaiting_me.label })
              : null,
            cand.customerDeadline || cand.suggestedFollowupTime
              ? el('span', {
                  class: 'gov-meta tabular-nums',
                  text: [
                    cand.suggestedFollowupTime ? `建议 ${cand.suggestedFollowupTime}` : null,
                    cand.customerDeadline ? `对方期限 ${cand.customerDeadline}` : null,
                  ].filter(Boolean).join(' · '),
                })
              : null,
          ),
          el('strong', { text: cand.recommendation || primaryWi.title }),
          cand.nextStep ? el('p', { text: cand.nextStep }) : null,
        ),
        el('div', { class: 'contact-nextstep-actions' },
          el('button', {
            type: 'button',
            class: 'btn-primary btn-sm',
            text: '查看判断依据',
            onClick: () => openWorkItemEvidence(primaryWi.id, 'relationships'),
          }),
        ),
      ),
    );
  }

  // 3. First-Class Sub-Tabs (动态与待办 | 关系网络 | 资料与履历)
  const tabs = [
    { key: 'activity', label: '动态与待办', count: visibleTimeline.length },
    { key: 'network', label: '关系网络', count: relCount },
    { key: 'profile', label: '资料与履历', count: (person.affiliations || []).length || null },
  ];
  const tabBar = el('div', { class: 'contact-workspace-tabs', role: 'tablist', 'aria-label': '联系人详情页签' },
    ...tabs.map((tab) => el('button', {
      type: 'button',
      role: 'tab',
      class: `contact-ws-tab${activeTab === tab.key ? ' active' : ''}`,
      'aria-selected': String(activeTab === tab.key),
      dataset: { contactTab: tab.key },
      onClick: () => {
        state.relationships.activeTab = tab.key;
        rerenderDetail();
      },
    },
    el('span', { text: tab.label }),
    tab.count !== null && tab.count !== undefined ? el('b', { text: String(tab.count) }) : null)),
  );
  detailFrag.appendChild(tabBar);

  // 4. Tab Content Panels
  if (activeTab === 'network') {
    detailFrag.appendChild(renderStructuredRelationCard({
      person,
      relationGraph,
      apiFetch,
      onSelectPeer: (peerId) => {
        state.relationships.selectedPersonId = peerId;
        renderContactListFn();
        loadPersonDetail(peerId);
      },
      onRefresh: async () => {
        await loadPersonDetail(person.id);
      },
    }));
  } else if (activeTab === 'profile') {
    detailFrag.appendChild(renderProfileAndCareerSections({
      data,
      apiFetch,
      includeRelations: false,
      onRefresh: async () => {
        await Promise.all([loadPeople?.({ preserveSelected: true }), loadBrief?.()]);
      },
    }));
  } else {
    // Activity & Work Items Tab
    if (visibleWorkItems.length > 0) {
      const allProjects = state.catalog?.projects || [];
      const allPeople = state.relationships.people || [];
      detailFrag.appendChild(el('section', { class: 'contact-card-section', 'aria-label': '关联事项' },
        el('h3', { text: activeProject ? `${activeProject.name} · 关联事项（${visibleWorkItems.length}）` : `关联事项（${visibleWorkItems.length}）` }),
        el('div', { class: 'contact-wi-list' },
          ...visibleWorkItems.map((wi) => {
            const st = WORK_ITEM_STATUS[wi.status] || { label: wi.status, tone: 'tone-neutral' };
            const inlineEditPanel = el('div', { class: 'contact-wi-inline-editor', hidden: true });
            let editBtn = null;

            if (apiFetch) {
              const wiProjSelect = el('select', { class: 'compact-select', 'aria-label': '调整事项所属项目' },
                el('option', { value: '', text: '未归属项目' }),
                ...allProjects.map((pr) => {
                  const opt = el('option', { value: pr.id, text: pr.name });
                  if (pr.id === (wi.project_id || wi.projectId)) opt.selected = true;
                  return opt;
                }),
                el('option', { value: '__new__', text: '+ 新建项目…' }),
              );
              const wiNewProjInput = el('input', {
                type: 'text',
                class: 'compact-input',
                placeholder: '新项目名称',
                'aria-label': '新项目名称',
                hidden: true,
              });
              wiProjSelect.addEventListener('change', () => {
                wiNewProjInput.hidden = wiProjSelect.value !== '__new__';
                if (!wiNewProjInput.hidden) wiNewProjInput.focus();
              });
              const wiPersonSelect = el('select', { class: 'compact-select', 'aria-label': '调整事项主联系人' },
                el('option', { value: '', text: '未归属联系人' }),
                ...allPeople.map((p) => {
                  const opt = el('option', { value: p.id, text: `[${p.tier || 'B'}] ${p.display_name}` });
                  if (p.id === wi.person_id) opt.selected = true;
                  return opt;
                }),
              );
              const saveWiBtn = el('button', {
                type: 'button',
                class: 'btn-primary btn-xs',
                text: '保存归属',
                onClick: async () => {
                  const isNewProj = wiProjSelect.value === '__new__';
                  const newProjName = isNewProj ? wiNewProjInput.value.trim() : '';
                  if (isNewProj && !newProjName) {
                    showToast('请输入新项目名称', { error: true });
                    wiNewProjInput.focus();
                    return;
                  }
                  saveWiBtn.disabled = true;
                  try {
                    const ops = [];
                    const currentProjId = wi.project_id || wi.projectId || '';
                    if (isNewProj || wiProjSelect.value !== currentProjId) {
                      ops.push(apiFetch(`/api/v1/work-items/${encodeURIComponent(wi.id)}/project`, {
                        method: 'PATCH',
                        body: JSON.stringify(isNewProj ? { projectName: newProjName } : { projectId: wiProjSelect.value || null }),
                      }));
                    }
                    const currentPersonId = wi.person_id || '';
                    if (wiPersonSelect.value !== currentPersonId) {
                      ops.push(apiFetch(`/api/v1/work-items/${encodeURIComponent(wi.id)}/people`, {
                        method: 'PATCH',
                        body: JSON.stringify({ primaryPersonId: wiPersonSelect.value || null }),
                      }));
                    }
                    if (ops.length === 0) {
                      inlineEditPanel.hidden = true;
                      return;
                    }
                    await Promise.all(ops);
                    inlineEditPanel.hidden = true;
                    showToast('已更新事项归属并锁定');
                    await Promise.all([loadCatalog?.({ force: true }), loadPeople?.({ preserveSelected: true }), loadBrief?.()]);
                  } catch (err) {
                    if (err.status !== 401) showToast(`更新归属失败：${err.message}`, { error: true });
                  } finally {
                    saveWiBtn.disabled = false;
                  }
                },
              });
              inlineEditPanel.append(
                el('label', {}, el('span', { text: '项目' }), wiProjSelect),
                wiNewProjInput,
                el('label', {}, el('span', { text: '主联系人' }), wiPersonSelect),
                el('div', { class: 'contact-wi-editor-actions' },
                  saveWiBtn,
                  el('button', {
                    type: 'button',
                    class: 'btn-ghost btn-xs',
                    text: '取消',
                    onClick: () => {
                      inlineEditPanel.hidden = true;
                      if (editBtn) editBtn.setAttribute('aria-expanded', 'false');
                    },
                  }),
                ),
              );

              editBtn = el('button', {
                type: 'button',
                class: 'btn-ghost btn-xs',
                text: '调整归属',
                'aria-expanded': 'false',
                onClick: () => {
                  const next = inlineEditPanel.hidden;
                  inlineEditPanel.hidden = !next;
                  editBtn.setAttribute('aria-expanded', String(next));
                },
              });
            }

            return el('div', { class: 'contact-wi-card' },
              el('div', { class: 'contact-wi-row' },
                el('div', { class: 'contact-wi-copy' },
                  el('div', { class: 'contact-wi-title-line' },
                    el('span', { class: `status-badge ${st.tone}`, text: st.label }),
                    wi.project_name ? el('span', { class: 'dir-proj-pill', text: wi.project_name }) : null,
                    wi.participantRole && wi.participantRole !== 'primary'
                      ? el('span', { class: 'status-badge tone-blue', text: PARTICIPANT_ROLE_LABELS[wi.participantRole] || wi.participantRole })
                      : null,
                    el('strong', { text: wi.title }),
                  ),
                  wi.candidate?.nextStep ? el('p', { class: 'gov-meta', text: wi.candidate.nextStep }) : null,
                ),
                el('div', { class: 'contact-wi-row-actions' },
                  editBtn,
                  el('button', {
                    type: 'button',
                    class: 'btn-secondary btn-xs',
                    text: '判断依据',
                    onClick: () => openWorkItemEvidence(wi.id, 'relationships'),
                  }),
                ),
              ),
              apiFetch ? inlineEditPanel : null,
            );
          })),
      ));
    }

    if (sourceNotices.length > 0) {
      const noticeBox = el('div', { class: 'contact-notices' });
      for (const notice of sourceNotices) {
        const isErr = notice.type === 'unauthorized';
        noticeBox.appendChild(
          el('div', { class: `inline-alert ${isErr ? 'inline-alert-error' : 'inline-alert-warn'}` },
            el('span', { text: notice.message })),
        );
      }
      detailFrag.appendChild(noticeBox);
    }

    const timelineWrap = el('div', { class: 'contact-timeline', 'aria-label': '跨渠道沟通时间线' });
    if (visibleTimeline.length === 0) {
      timelineWrap.appendChild(
        activeProject
          ? el('div', { class: 'contact-tl-filtered-empty' },
              el('span', { class: 'gov-meta', text: `${activeProject.name} 暂无关联的沟通记录。` }),
              el('button', {
                type: 'button',
                class: 'btn-ghost btn-xs',
                text: '查看全部项目',
                onClick: () => {
                  state.relationships.selectedProjectId = '';
                  rerenderDetail();
                },
              }))
          : el('p', { class: 'gov-meta', text: '暂无该联系人的沟通记录。' }),
      );
    } else {
      const tlFrag = document.createDocumentFragment();
      for (const entry of visibleTimeline) {
        const restricted = entry.availability === 'unauthorized' || !entry.authorized;
        const missing = entry.availability === 'missing';
        const chLabel = CHANNEL_LABELS[entry.channel] || entry.channel;

        tlFrag.appendChild(
          el('article', {
            class: `timeline-item${restricted ? ' is-restricted' : ''}${missing ? ' is-missing' : ''}`,
          },
          el('span', { class: 'timeline-channel-badge', text: chLabel.slice(0, 2) }),
          el('div', { class: 'timeline-body' },
            el('div', { class: 'timeline-meta' },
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
            el('div', { class: 'timeline-footer' },
              el('span', { class: 'gov-meta', text: `来源：${entry.sourceName}` }),
              entry.isOverriddenToPerson
                ? el('span', { class: 'status-badge tone-blue', text: '人工归属到此人' })
                : null,
              entry.pinMode === 'excluded'
                ? el('span', { class: 'status-badge tone-neutral', text: '已从事项移出' })
                : null,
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
          )),
        );
      }
      timelineWrap.appendChild(tlFrag);
    }
    detailFrag.appendChild(timelineWrap);
  }

  detailBody.appendChild(detailFrag);
}
