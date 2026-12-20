import { clearNode, el, formatLocalTime, showToast, svgIcon } from './dom.mjs';

const DEFAULT_MODEL_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek（OpenAI 兼容）', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', requiresApiKey: true, hint: '填入 DeepSeek API Key 即可用于真实简报与草稿生成。' },
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', requiresApiKey: true, hint: '填入 OpenAI API Key，或修改端点接入企业代理。' },
  { id: 'anthropic', label: 'Anthropic Claude', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-5', requiresApiKey: true, hint: '使用 Anthropic Messages 接口（支持 Claude / DeepSeek Anthropic 端点）。' },
  { id: 'ollama', label: 'Ollama 本地模型（免 Key）', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen3:14b', requiresApiKey: false, hint: '推理完全留在本机或内网，无需 API Key。' },
  { id: 'custom_openai', label: '自定义 OpenAI 兼容端点', provider: 'openai', baseUrl: '', defaultModel: '', requiresApiKey: true, hint: '适用于 vLLM、OneAPI、SiliconFlow、通义千问、Moonshot 等兼容端点。' },
  { id: 'mock', label: '离线 Mock（仅演示/测试）', provider: 'mock', baseUrl: '', defaultModel: 'mock-deterministic-v1', requiresApiKey: false, hint: '离线模拟模型，不发起网络请求。' },
];

async function copyText(text, okMsg = '已复制到剪贴板') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(okMsg);
  } catch {
    showToast('复制失败，请手动选中文本复制', { error: true });
  }
}

export function renderModelSettingsView(body, { state, apiFetch, refreshModelSettings }) {
  const data = state.governance.modelData;
  if (!data) {
    body.appendChild(el('p', { class: 'gov-meta', text: '正在加载模型配置…' }));
    return;
  }

  const settings = data.settings || {};
  const presets = Array.isArray(settings.presets) && settings.presets.length
    ? settings.presets
    : DEFAULT_MODEL_PRESETS;
  const primary = settings.primary || { preset: 'mock', provider: 'mock', baseUrl: '', model: 'mock-deterministic-v1', hasApiKey: false };
  const review = settings.review || { enabled: false, preset: primary.preset, provider: primary.provider, baseUrl: primary.baseUrl, model: primary.model, hasApiKey: false };
  const latest = data.latestPreflight || null;
  const isDemo = Boolean(state.sampleData);

  const presetSelect = el(
    'select',
    { id: 'model-preset-select', name: 'preset' },
    ...presets.map((p) => el('option', { value: p.id, text: p.label, selected: p.id === primary.preset })),
  );
  const providerSelect = el(
    'select',
    { id: 'model-provider-select', name: 'provider' },
    el('option', { value: 'openai', text: 'OpenAI 兼容 (/chat/completions)', selected: primary.provider === 'openai' }),
    el('option', { value: 'anthropic', text: 'Anthropic Messages (/v1/messages)', selected: primary.provider === 'anthropic' }),
    el('option', { value: 'ollama', text: 'Ollama 本地 (/api/chat)', selected: primary.provider === 'ollama' }),
    el('option', { value: 'mock', text: '离线 Mock', selected: primary.provider === 'mock' }),
  );
  const baseUrlInput = el('input', {
    id: 'model-base-url-input',
    name: 'baseUrl',
    type: 'url',
    value: primary.baseUrl || '',
    placeholder: 'https://api.deepseek.com/v1',
  });
  const modelNameInput = el('input', {
    id: 'model-name-input',
    name: 'model',
    type: 'text',
    value: primary.model || '',
    placeholder: '例如 deepseek-chat 或 qwen3:14b',
  });
  const apiKeyInput = el('input', {
    id: 'model-api-key-input',
    name: 'apiKey',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: primary.hasApiKey
      ? `已加密保存（${primary.apiKeyHint || '••••'}），留空保持不变`
      : '填入 API Key（AES-256-GCM 加密保存在本地）',
  });
  const presetHint = el('p', { class: 'gov-meta mail-form-wide', id: 'model-preset-hint', text: '' });

  const baseUrlLabel = el('label', {}, '接口地址 (Base URL)', baseUrlInput);
  const apiKeyLabel = el('label', { class: 'mail-form-wide' }, 'API Key（本地加密存储）', apiKeyInput);

  function syncFieldVisibility(fromPresetChange = false) {
    const selectedPreset = presets.find((p) => p.id === presetSelect.value);
    if (fromPresetChange && selectedPreset) {
      providerSelect.value = selectedPreset.provider;
      if (selectedPreset.baseUrl !== undefined) baseUrlInput.value = selectedPreset.baseUrl;
      if (selectedPreset.defaultModel !== undefined) modelNameInput.value = selectedPreset.defaultModel;
    }
    const prov = providerSelect.value;
    const isMock = prov === 'mock';
    const needsKey = prov === 'openai' || prov === 'anthropic';
    baseUrlLabel.hidden = isMock;
    apiKeyLabel.hidden = !needsKey;
    presetHint.textContent = selectedPreset?.hint || '保存后 API 与后台 Worker 立即生效，无需重启服务。';
  }

  presetSelect.addEventListener('change', () => syncFieldVisibility(true));
  providerSelect.addEventListener('change', () => syncFieldVisibility(false));
  syncFieldVisibility(false);

  // Optional tiered review model controls
  const reviewToggle = el('input', {
    type: 'checkbox',
    id: 'review-model-enabled',
    checked: Boolean(review.enabled),
  });
  const reviewProviderSelect = el(
    'select',
    { id: 'review-provider-select', name: 'reviewProvider' },
    el('option', { value: 'openai', text: 'OpenAI 兼容', selected: review.provider === 'openai' }),
    el('option', { value: 'anthropic', text: 'Anthropic Messages', selected: review.provider === 'anthropic' }),
    el('option', { value: 'ollama', text: 'Ollama 本地', selected: review.provider === 'ollama' }),
    el('option', { value: 'mock', text: '离线 Mock', selected: review.provider === 'mock' }),
  );
  const reviewBaseUrlInput = el('input', {
    id: 'review-base-url-input',
    type: 'url',
    value: review.baseUrl || '',
    placeholder: '留空或填写独立复核端点',
  });
  const reviewModelInput = el('input', {
    id: 'review-model-name-input',
    type: 'text',
    value: review.model || '',
    placeholder: '例如 deepseek-reasoner 或 claude-sonnet-4-5',
  });
  const reviewApiKeyInput = el('input', {
    id: 'review-api-key-input',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: review.hasApiKey
      ? `已加密保存（${review.apiKeyHint || '••••'}），留空保持不变`
      : '可选：留空则同端点复用主模型 Key',
  });
  const reviewGrid = el(
    'div',
    { class: 'mail-form-grid', hidden: !review.enabled },
    el('label', {}, '复核协议', reviewProviderSelect),
    el('label', {}, '复核模型名称', reviewModelInput),
    el('label', {}, '复核接口地址', reviewBaseUrlInput),
    el('label', {}, '复核 API Key（可选）', reviewApiKeyInput),
  );
  reviewToggle.addEventListener('change', () => {
    reviewGrid.hidden = !reviewToggle.checked;
  });

  const testResultBox = el('div', { class: 'model-test-result', id: 'model-test-result', hidden: !latest });
  function renderPreflightBanner(pf, schemaValid = null, errMsg = null) {
    clearNode(testResultBox);
    if (!pf && !errMsg) {
      testResultBox.hidden = true;
      return;
    }
    testResultBox.hidden = false;
    const ok = Boolean(pf?.ok) && !errMsg;
    testResultBox.className = `model-test-result ${ok ? 'is-ok' : 'is-error'}`;
    testResultBox.appendChild(
      el('strong', {
        text: ok
          ? `连通性测试通过 · ${pf.model || pf.provider}（${pf.latencyMs ?? 0} ms）`
          : `测试未通过：${errMsg || pf?.error || '请检查地址、模型名与 API Key'}`,
      }),
    );
    const metaParts = [];
    if (pf?.checkedAt) metaParts.push(`检查于 ${formatLocalTime(pf.checkedAt)}`);
    if (schemaValid === true) metaParts.push('结构化 JSON Schema 校验通过');
    if (pf?.inputTokens || pf?.outputTokens) metaParts.push(`Tokens ${pf.inputTokens}/${pf.outputTokens}`);
    if (metaParts.length) {
      testResultBox.appendChild(el('span', { class: 'gov-meta', text: metaParts.join(' · ') }));
    }
  }
  if (latest) renderPreflightBanner(latest);

  const testBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-sm',
    id: 'model-test-btn',
    text: '测试连接',
    onClick: async () => {
      testBtn.disabled = true;
      testBtn.textContent = '测试中…';
      try {
        const res = await apiFetch('/api/v1/model/test', {
          method: 'POST',
          body: JSON.stringify({
            role: 'primary',
            provider: providerSelect.value,
            baseUrl: baseUrlInput.value.trim(),
            model: modelNameInput.value.trim(),
            ...(apiKeyInput.value.trim() ? { apiKey: apiKeyInput.value.trim() } : {}),
          }),
        });
        renderPreflightBanner(res.preflight, res.schemaValid, res.ok ? null : res.error);
        if (res.ok) showToast(`模型连接正常（${res.preflight?.latencyMs ?? 0} ms）`);
        else showToast(`模型测试失败：${res.error || '请检查配置'}`, { error: true });
      } catch (err) {
        if (err.status !== 401) {
          renderPreflightBanner(null, false, err.message);
          showToast(`模型测试失败：${err.message}`, { error: true });
        }
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = '测试连接';
      }
    },
  });

  const saveBtn = el('button', {
    type: 'submit',
    class: 'btn-primary btn-sm',
    id: 'model-save-btn',
    text: '保存配置',
  });

  const form = el(
    'form',
    {
      class: 'model-settings-card',
      id: 'model-settings-form',
      autocomplete: 'off',
      onSubmit: async (event) => {
        event.preventDefault();
        saveBtn.disabled = true;
        try {
          const payload = {
            primary: {
              preset: presetSelect.value,
              provider: providerSelect.value,
              baseUrl: baseUrlInput.value.trim(),
              model: modelNameInput.value.trim(),
              ...(apiKeyInput.value.trim() ? { apiKey: apiKeyInput.value.trim() } : {}),
            },
            review: reviewToggle.checked
              ? {
                  enabled: true,
                  provider: reviewProviderSelect.value,
                  baseUrl: reviewBaseUrlInput.value.trim(),
                  model: reviewModelInput.value.trim(),
                  ...(reviewApiKeyInput.value.trim() ? { apiKey: reviewApiKeyInput.value.trim() } : {}),
                }
              : { enabled: false },
          };
          await apiFetch('/api/v1/model/settings', {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          showToast('模型配置已加密保存，API 与后台 Worker 已立即生效');
          await refreshModelSettings();
        } catch (err) {
          if (err.status !== 401) {
            showToast(`保存失败：${err.message}`, { error: true });
          }
        } finally {
          saveBtn.disabled = false;
        }
      },
    },
    el('div', { class: 'source-section-head' },
      el('div', {},
        el('h3', { text: '模型与推理端点' }),
        el('p', {
          text: isDemo
            ? '当前处于样例模式，仅在内存沙箱演示；切回真实工作区后配置会加密持久化。'
            : '支持云端模型或本机 Ollama，API Key 使用 AES-256-GCM 加密保存在本地，保存后无需重启。',
        }),
      ),
      el('span', {
        class: `status-badge ${primary.provider === 'mock' ? 'tone-neutral' : 'tone-green'}`,
        text: settings.source === 'saved' ? `已配置 · ${primary.model || primary.provider}` : `环境默认 · ${primary.provider}`,
      }),
    ),
    el('div', { class: 'mail-form-grid' },
      el('label', {}, '快捷预设', presetSelect),
      el('label', {}, '接口协议', providerSelect),
      baseUrlLabel,
      el('label', {}, '模型名称', modelNameInput),
      apiKeyLabel,
      presetHint,
    ),
    el('details', { class: 'model-review-details', open: Boolean(review.enabled) },
      el('summary', { text: '高级：分层复核模型（可选）' }),
      el('label', { class: 'sync-toggle-label' },
        reviewToggle,
        el('span', { text: '高风险事项启用独立复核模型（例如小模型提取 + 强模型复核）' }),
      ),
      reviewGrid,
    ),
    testResultBox,
    el('div', { class: 'gov-actions' }, testBtn, saveBtn),
  );

  body.appendChild(form);
}

export function renderMcpSetupView(body, { state, apiFetch }) {
  const data = state.governance.mcpData;
  if (!data) {
    body.appendChild(el('p', { class: 'gov-meta', text: '正在加载 MCP 安全接入配置…' }));
    return;
  }

  let currentConfigText = data.configs?.claudeDesktop || '';
  const codeBlock = el('pre', { class: 'mcp-code-block', id: 'mcp-config-json', text: currentConfigText });
  const scopeStatus = el('span', { class: 'gov-meta', id: 'mcp-scope-status', text: '当前为默认全量授权范围（已撤权来源自动屏蔽）' });

  body.appendChild(
    el('section', { class: 'mcp-setup-card' },
      el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '只读 MCP 安全上下文网关' }),
          el('p', { text: '让 Claude Desktop、Cursor 或其他外部 Agent 安全读取你的跨渠道已核实简报，无需交出邮箱和飞书密码。' }),
        ),
        el('span', { class: 'status-badge tone-green', text: '只读 · 可撤权' }),
      ),
      el('ul', { class: 'mcp-guardrails-list' },
        ...(data.guardrails || []).map((item) => el('li', { text: item })),
      ),
    ),
  );

  // Scoped MCP Config Generator
  const availableConns = Array.isArray(data.availableConnections) ? data.availableConnections : [];
  if (availableConns.length > 0 && typeof apiFetch === 'function') {
    const connChecks = new Map();
    const auditCheckbox = el('input', { type: 'checkbox', id: 'mcp-audit-log-toggle', checked: true });
    const genBtn = el('button', {
      type: 'button',
      class: 'btn-secondary btn-sm',
      id: 'mcp-generate-scoped-btn',
      text: '按勾选来源生成受限配置',
      onClick: async () => {
        const selected = [...connChecks.entries()].filter(([, box]) => box.checked).map(([id]) => id);
        const allSelected = selected.length === availableConns.length;
        genBtn.disabled = true;
        try {
          const res = await apiFetch('/api/v1/mcp/scoped-config', {
            method: 'POST',
            body: JSON.stringify({
              connectionIds: allSelected ? null : selected,
              includeAuditLog: Boolean(auditCheckbox.checked),
            }),
          });
          currentConfigText = res.configJson || currentConfigText;
          codeBlock.textContent = currentConfigText;
          scopeStatus.textContent = allSelected
            ? '已更新为全量授权范围配置'
            : `已收敛为 ${res.scopedConnectionCount} 个来源（${res.scopedSourceCount} 条可见原文）`;
          showToast(allSelected ? '已生成全量授权只读 MCP 配置' : `已生成受限 MCP 配置（限定 ${res.scopedConnectionCount} 个来源）`);
        } catch (err) {
          if (err.status !== 401) showToast(`生成受限配置失败: ${err.message}`, { error: true });
        } finally {
          genBtn.disabled = false;
        }
      },
    });

    const scopeGrid = el('div', { class: 'feishu-chat-picker-list' });
    for (const conn of availableConns) {
      const box = el('input', { type: 'checkbox', value: conn.id, checked: conn.status !== 'revoked' });
      connChecks.set(conn.id, box);
      scopeGrid.appendChild(
        el('label', { class: 'feishu-chat-option' },
          box,
          el('span', { class: 'feishu-chat-option-copy' },
            el('strong', { text: conn.label }),
            el('small', { text: `${conn.channel} · ${conn.sourceCount || 0} 条${conn.status === 'revoked' ? ' · 已撤权' : ''}` }),
          ),
        ),
      );
    }

    body.appendChild(
      el('section', { class: 'mcp-setup-card' },
        el('div', { class: 'source-section-head' },
          el('div', {},
            el('h3', { text: '按来源收敛外部 Agent 权限' }),
            el('p', { text: '只勾选允许外部 Agent 读取的渠道（例如仅开放项目群，不开放高管邮箱），一键生成受限配置。' }),
          ),
          genBtn,
        ),
        scopeGrid,
        el('div', { class: 'mcp-scope-footer' },
          el('label', { class: 'sync-toggle-label' },
            auditCheckbox,
            el('span', { text: '启用只读访问审计日志（写入本地 mcp-audit.jsonl，可在「安全与审计」查看）' }),
          ),
          scopeStatus,
        ),
      ),
    );
  }

  body.appendChild(
    el('section', { class: 'mcp-setup-card' },
      el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '一键配置 JSON（Claude Desktop / Cursor / 通用 MCP）' }),
          el('p', { text: '复制到客户端的 MCP 配置文件即可直接使用，默认以操作系统级只读方式打开本地数据库。' }),
        ),
        el('button', {
          type: 'button',
          class: 'btn-primary btn-sm icon-label',
          id: 'mcp-copy-config-btn',
          onClick: () => copyText(currentConfigText, '已复制 MCP 配置 JSON'),
        }, svgIcon('i-copy', 14, 14), el('span', { text: '复制配置' })),
      ),
      codeBlock,
    ),
  );

  body.appendChild(
    el('section', { class: 'mcp-setup-card' },
      el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '开放给外部 Agent 的 4 个只读工具' }),
          el('p', { text: '所有工具均标记 readOnlyHint=true，绝不提供发邮件、发消息或修改本地数据的写接口。' }),
        ),
      ),
      el('div', { class: 'mcp-tools-grid' },
        ...(data.tools || []).map((tool) =>
          el('article', { class: 'mcp-tool-item' },
            el('code', { text: tool.name }),
            el('p', { text: tool.summary }),
          ),
        ),
      ),
    ),
  );
}

const AUDIT_CATEGORY_LABELS = {
  all: '全部',
  guardrail: '判断护栏',
  access: '权限与会话',
  mcp: 'MCP 访问',
  config: '系统变更',
};

const AUDIT_SEVERITY_META = {
  block: { label: '已拦截', tone: 'tone-error' },
  warn: { label: '需核实', tone: 'tone-gold' },
  info: { label: '记录', tone: 'tone-neutral' },
};

const AUDIT_ACTOR_LABELS = {
  pipeline: '判断流水线',
  mcp: '外部 MCP Agent',
  user: '当前用户',
  admin: '管理员',
  system: '系统护栏',
};

export function renderAuditTrailView(body, { state, refreshAuditEvents }) {
  const data = state.governance.auditData;
  const activeCat = state.governance.auditCategory || 'all';
  if (!data) {
    body.appendChild(el('p', { class: 'gov-meta', text: '正在加载安全护栏与审计记录…' }));
    return;
  }

  const s = data.summary || {};
  body.appendChild(
    el('section', { class: 'audit-kpi-grid', 'aria-label': '安全护栏指标' },
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '程序校验拦截' }),
        el('strong', { class: 'audit-kpi-value', text: String(s.guardrailBlocks ?? 0) }),
        el('small', { text: `累计 ${s.judgmentRuns ?? 0} 次判断运行` }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '复核修正 / 待核实' }),
        el('strong', { class: 'audit-kpi-value', text: `${s.reviewerRevisions ?? 0} / ${s.pendingVerifications ?? 0}` }),
        el('small', { text: '高风险隔离复核自动降级' }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '撤权与撤回隔离' }),
        el('strong', { class: 'audit-kpi-value', text: `${s.revokedConnections ?? 0} / ${s.retractedSources ?? 0}` }),
        el('small', { text: '连接撤权 / 消息撤回条数' }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: 'MCP 只读访问' }),
        el('strong', { class: 'audit-kpi-value', text: String(s.mcpCallsTotal ?? 0) }),
        el('small', { text: s.mcpCallsDenied ? `已拦截 ${s.mcpCallsDenied} 次越权` : `活跃设备会话 ${s.activeSessions ?? 0}` }),
      ),
    ),
  );

  const filterBar = el('div', { class: 'audit-filter-bar' },
    el('div', { class: 'audit-filter-pills', role: 'group', 'aria-label': '审计分类筛选' },
      ...Object.entries(AUDIT_CATEGORY_LABELS).map(([catKey, label]) =>
        el('button', {
          type: 'button',
          class: `audit-pill${activeCat === catKey ? ' active' : ''}`,
          'aria-pressed': String(activeCat === catKey),
          text: label,
          onClick: () => {
            state.governance.auditCategory = catKey;
            void refreshAuditEvents(catKey);
          },
        }),
      ),
    ),
    el('button', {
      type: 'button',
      class: 'btn-ghost btn-sm icon-label',
      onClick: () => void refreshAuditEvents(activeCat),
    }, svgIcon('i-refresh', 14, 14), el('span', { text: '刷新记录' })),
  );
  body.appendChild(filterBar);

  const events = Array.isArray(data.events) ? data.events : [];
  if (events.length === 0) {
    body.appendChild(
      el('div', { class: 'source-empty-inline' },
        el('span', { text: '当前分类下暂无安全或审计记录。当发生判断护栏拦截、来源撤权、模型变更或外部 MCP 访问时会自动记录在此。' }),
      ),
    );
    return;
  }

  const list = el('div', { class: 'audit-event-list', id: 'audit-event-list' });
  for (const ev of events) {
    const sev = AUDIT_SEVERITY_META[ev.severity] || AUDIT_SEVERITY_META.info;
    const catLabel = AUDIT_CATEGORY_LABELS[ev.category] || ev.category;
    const actorLabel = AUDIT_ACTOR_LABELS[ev.actor] || ev.actor;
    list.appendChild(
      el('article', { class: `audit-event-row severity-${ev.severity || 'info'}` },
        el('div', { class: 'audit-event-head' },
          el('span', { class: `status-badge ${sev.tone}`, text: sev.label }),
          el('span', { class: 'audit-event-cat', text: catLabel }),
          el('span', { class: 'audit-event-actor', text: actorLabel }),
          el('span', { class: 'audit-event-time tabular-nums', text: formatLocalTime(ev.createdAt) }),
        ),
        el('p', { class: 'audit-event-summary', text: ev.summary }),
      ),
    );
  }
  body.appendChild(list);
}
