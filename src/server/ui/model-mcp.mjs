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

export function renderMcpSetupView(body, { state }) {
  const data = state.governance.mcpData;
  if (!data) {
    body.appendChild(el('p', { class: 'gov-meta', text: '正在加载 MCP 安全接入配置…' }));
    return;
  }

  const configText = data.configs?.claudeDesktop || '';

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
          onClick: () => copyText(configText, '已复制 MCP 配置 JSON'),
        }, svgIcon('i-copy', 14, 14), el('span', { text: '复制配置' })),
      ),
      el('pre', { class: 'mcp-code-block', id: 'mcp-config-json', text: configText }),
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
