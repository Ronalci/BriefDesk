import { clearNode, el, formatLocalTime, showToast, svgIcon } from './dom.mjs';

const DEFAULT_MODEL_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', requiresApiKey: true, hint: '填入 DeepSeek API Key 即可使用。' },
  { id: 'aliyun', label: '通义千问（阿里云）', provider: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModel: 'qwen-plus', requiresApiKey: true, hint: '推荐 qwen-plus 主用，qwen-turbo 辅助提取。' },
  { id: 'volcengine', label: '豆包（火山引擎）', provider: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', defaultModel: 'doubao-1-5-pro-32k-250115', requiresApiKey: true, hint: '填入火山方舟 API Key 与模型或接入点 ID。' },
  { id: 'zhipu', label: '智谱 GLM', provider: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: 'glm-4-plus', requiresApiKey: true, hint: '填入智谱 API Key 即可使用。' },
  { id: 'moonshot', label: 'Kimi（Moonshot）', provider: 'openai', baseUrl: 'https://api.moonshot.cn/v1', defaultModel: 'moonshot-v1-8k', requiresApiKey: true, hint: '填入 Moonshot API Key 即可使用。' },
  { id: 'openai', label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', requiresApiKey: true, hint: '填入 OpenAI API Key，或改成企业代理地址。' },
  { id: 'anthropic', label: 'Claude（Anthropic）', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-5', requiresApiKey: true, hint: '支持 Claude 与 DeepSeek Anthropic 接口。' },
  { id: 'ollama', label: 'Ollama 本地模型（免 Key）', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', defaultModel: 'qwen3:14b', requiresApiKey: false, hint: '全本地运行，免 Key；需先启动 ollama serve。' },
  { id: 'custom_openai', label: '自定义接口（OpenAI 兼容）', provider: 'openai', baseUrl: '', defaultModel: '', requiresApiKey: true, hint: '适用于 vLLM、OneAPI、SiliconFlow 等兼容服务。' },
  { id: 'mock', label: '离线模拟（仅演示）', provider: 'mock', baseUrl: '', defaultModel: 'mock-deterministic-v1', requiresApiKey: false, hint: '仅离线模拟，不发请求。' },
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
  const utility = settings.utility || { enabled: false, preset: primary.preset, provider: primary.provider, baseUrl: primary.baseUrl, model: primary.model, hasApiKey: false };
  const failover = settings.failover || { enabled: false, providers: [] };
  const primaryFailover = failover.providers?.[0] || {
    preset: 'aliyun',
    provider: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    hasApiKey: false,
  };
  const latest = data.latestPreflight || null;
  const isDemo = Boolean(state.sampleData);

  const presetSelect = el(
    'select',
    { id: 'model-preset-select', name: 'preset', disabled: isDemo },
    ...presets.map((p) => el('option', { value: p.id, text: p.label, selected: p.id === primary.preset })),
  );
  const providerSelect = el(
    'select',
    { id: 'model-provider-select', name: 'provider', disabled: isDemo },
    el('option', { value: 'openai', text: 'OpenAI 兼容', selected: primary.provider === 'openai' }),
    el('option', { value: 'anthropic', text: 'Anthropic', selected: primary.provider === 'anthropic' }),
    el('option', { value: 'ollama', text: 'Ollama 本地', selected: primary.provider === 'ollama' }),
    el('option', { value: 'mock', text: '离线模拟', selected: primary.provider === 'mock' }),
  );
  const baseUrlInput = el('input', {
    id: 'model-base-url-input',
    name: 'baseUrl',
    type: 'url',
    value: primary.baseUrl || '',
    placeholder: 'https://api.deepseek.com/v1',
    disabled: isDemo,
  });
  const modelNameInput = el('input', {
    id: 'model-name-input',
    name: 'model',
    type: 'text',
    value: primary.model || '',
    placeholder: '例如 deepseek-chat 或 qwen3:14b',
    disabled: isDemo,
  });
  const apiKeyInput = el('input', {
    id: 'model-api-key-input',
    name: 'apiKey',
    type: 'password',
    autocomplete: 'new-password',
    disabled: isDemo,
    placeholder: primary.hasApiKey
      ? `已保存（${primary.apiKeyHint || '••••'}），留空不变`
      : '填入 API Key（仅存本机）',
  });
  const presetHint = el('p', { class: 'gov-meta mail-form-wide', id: 'model-preset-hint', text: '' });

  const presetLabel = el('label', {}, '服务商', presetSelect);
  const providerLabel = el('label', {}, '接口协议（高级）', providerSelect);
  const baseUrlLabel = el('label', {}, '接口地址', baseUrlInput);
  const apiKeyLabel = el('label', { class: 'mail-form-wide' }, 'API Key', apiKeyInput);

  function syncFieldVisibility(fromPresetChange = false) {
    const selectedPreset = presets.find((p) => p.id === presetSelect.value);
    if (fromPresetChange && selectedPreset) {
      providerSelect.value = selectedPreset.provider;
      if (selectedPreset.baseUrl !== undefined) baseUrlInput.value = selectedPreset.baseUrl;
      if (selectedPreset.defaultModel !== undefined) modelNameInput.value = selectedPreset.defaultModel;
    }
    const prov = providerSelect.value;
    const isMock = prov === 'mock';
    const isCustom = presetSelect.value === 'custom_openai';
    const needsKey = prov === 'openai' || prov === 'anthropic';
    providerLabel.hidden = !isCustom;
    baseUrlLabel.hidden = isMock;
    baseUrlLabel.classList.toggle('mail-form-wide', !isCustom);
    apiKeyLabel.hidden = !needsKey;
    presetHint.textContent = selectedPreset?.hint || '保存后立即生效，无需重启。';
  }

  presetSelect.addEventListener('change', () => syncFieldVisibility(true));
  providerSelect.addEventListener('change', () => syncFieldVisibility(false));
  syncFieldVisibility(false);

  // Optional tiered review model controls
  const reviewToggle = el('input', {
    type: 'checkbox',
    id: 'review-model-enabled',
    checked: Boolean(review.enabled),
    disabled: isDemo,
  });
  const selectablePresets = presets.filter((p) => p.provider !== 'mock');
  const guessPresetId = (cfg) => {
    if (cfg?.preset && selectablePresets.some((p) => p.id === cfg.preset)) return cfg.preset;
    const byUrl = cfg?.baseUrl ? selectablePresets.find((p) => p.baseUrl && cfg.baseUrl.startsWith(p.baseUrl)) : null;
    if (byUrl) return byUrl.id;
    return selectablePresets.find((p) => p.provider === cfg?.provider)?.id || selectablePresets[0]?.id || 'deepseek';
  };
  const reviewPresetSelect = el(
    'select',
    { id: 'review-preset-select', name: 'reviewPreset', disabled: isDemo },
    ...selectablePresets.map((p) => el('option', { value: p.id, text: p.label, selected: p.id === guessPresetId(review) })),
  );
  const reviewProviderSelect = el(
    'select',
    { id: 'review-provider-select', name: 'reviewProvider', disabled: isDemo },
    el('option', { value: 'openai', text: 'OpenAI 兼容', selected: review.provider === 'openai' }),
    el('option', { value: 'anthropic', text: 'Anthropic', selected: review.provider === 'anthropic' }),
    el('option', { value: 'ollama', text: 'Ollama 本地', selected: review.provider === 'ollama' }),
    el('option', { value: 'mock', text: '离线模拟', selected: review.provider === 'mock' }),
  );
  const reviewBaseUrlInput = el('input', {
    id: 'review-base-url-input',
    type: 'url',
    value: review.baseUrl || '',
    placeholder: '留空同主模型',
    disabled: isDemo,
  });
  const reviewModelInput = el('input', {
    id: 'review-model-name-input',
    type: 'text',
    value: review.model || '',
    placeholder: '例如 deepseek-reasoner / claude-sonnet-4-5',
    disabled: isDemo,
  });
  const reviewApiKeyInput = el('input', {
    id: 'review-api-key-input',
    type: 'password',
    autocomplete: 'new-password',
    disabled: isDemo,
    placeholder: review.hasApiKey
      ? `已保存（${review.apiKeyHint || '••••'}），留空不变`
      : '可选，同地址留空复用主 Key',
  });
  reviewPresetSelect.addEventListener('change', () => {
    const picked = selectablePresets.find((p) => p.id === reviewPresetSelect.value);
    if (picked) {
      reviewProviderSelect.value = picked.provider;
      if (picked.baseUrl !== undefined) reviewBaseUrlInput.value = picked.baseUrl;
      if (picked.defaultModel !== undefined) reviewModelInput.value = picked.defaultModel;
    }
  });
  const reviewGrid = el(
    'div',
    { class: 'mail-form-grid', hidden: !review.enabled },
    el('label', {}, '复核服务商', reviewPresetSelect),
    el('label', {}, '复核模型', reviewModelInput),
    el('label', {}, '接口地址', reviewBaseUrlInput),
    el('label', {}, 'API Key（可选）', reviewApiKeyInput),
  );
  reviewToggle.addEventListener('change', () => {
    if (reviewToggle.checked && reviewProviderSelect.value === 'mock' && providerSelect.value !== 'mock') {
      reviewProviderSelect.value = providerSelect.value;
      if (selectablePresets.some((p) => p.id === presetSelect.value)) {
        reviewPresetSelect.value = presetSelect.value;
      }
      if (!reviewBaseUrlInput.value.trim() && baseUrlInput.value.trim()) {
        reviewBaseUrlInput.value = baseUrlInput.value.trim();
      }
      if (!reviewModelInput.value.trim() || /^mock/i.test(reviewModelInput.value.trim())) {
        reviewModelInput.value = modelNameInput.value.trim();
      }
    }
    reviewGrid.hidden = !reviewToggle.checked;
  });

  // Optional utility model (cheap/fast model for Stage 1 per-source extraction)
  const utilityToggle = el('input', {
    type: 'checkbox',
    id: 'utility-model-enabled',
    checked: Boolean(utility.enabled),
    disabled: isDemo,
  });
  const utilityPresetSelect = el(
    'select',
    { id: 'utility-preset-select', name: 'utilityPreset', disabled: isDemo },
    ...selectablePresets.map((p) => el('option', { value: p.id, text: p.label, selected: p.id === guessPresetId(utility) })),
  );
  const utilityProviderSelect = el(
    'select',
    { id: 'utility-provider-select', name: 'utilityProvider', disabled: isDemo },
    el('option', { value: 'openai', text: 'OpenAI 兼容', selected: utility.provider === 'openai' }),
    el('option', { value: 'anthropic', text: 'Anthropic', selected: utility.provider === 'anthropic' }),
    el('option', { value: 'ollama', text: 'Ollama 本地', selected: utility.provider === 'ollama' }),
    el('option', { value: 'mock', text: '离线模拟', selected: utility.provider === 'mock' }),
  );
  const utilityBaseUrlInput = el('input', {
    id: 'utility-base-url-input',
    name: 'utilityBaseUrl',
    type: 'url',
    value: utility.baseUrl || '',
    placeholder: '留空同主模型',
    disabled: isDemo,
  });
  const utilityModelInput = el('input', {
    id: 'utility-model-name-input',
    name: 'utilityModel',
    type: 'text',
    value: utility.model || '',
    placeholder: '例如 qwen-turbo / glm-4-flash',
    disabled: isDemo,
  });
  const utilityApiKeyInput = el('input', {
    id: 'utility-api-key-input',
    name: 'utilityApiKey',
    type: 'password',
    autocomplete: 'new-password',
    disabled: isDemo,
    placeholder: utility.hasApiKey
      ? `已保存（${utility.apiKeyHint || '••••'}），留空不变`
      : '可选，同地址留空复用主 Key',
  });
  utilityPresetSelect.addEventListener('change', () => {
    const picked = selectablePresets.find((p) => p.id === utilityPresetSelect.value);
    if (picked) {
      utilityProviderSelect.value = picked.provider;
      if (picked.baseUrl !== undefined) utilityBaseUrlInput.value = picked.baseUrl;
      if (picked.defaultModel !== undefined) utilityModelInput.value = picked.defaultModel;
    }
  });
  const utilityGrid = el(
    'div',
    { class: 'mail-form-grid', hidden: !utility.enabled },
    el('label', {}, '分流服务商', utilityPresetSelect),
    el('label', {}, '快模型', utilityModelInput),
    el('label', {}, '接口地址', utilityBaseUrlInput),
    el('label', {}, 'API Key（可选）', utilityApiKeyInput),
  );
  utilityToggle.addEventListener('change', () => {
    if (utilityToggle.checked && utilityProviderSelect.value === 'mock' && providerSelect.value !== 'mock') {
      utilityProviderSelect.value = providerSelect.value;
      if (selectablePresets.some((p) => p.id === presetSelect.value)) {
        utilityPresetSelect.value = presetSelect.value;
      }
      if (!utilityBaseUrlInput.value.trim() && baseUrlInput.value.trim()) {
        utilityBaseUrlInput.value = baseUrlInput.value.trim();
      }
      if (!utilityModelInput.value.trim() || /^mock/i.test(utilityModelInput.value.trim())) {
        utilityModelInput.value = modelNameInput.value.trim();
      }
    }
    utilityGrid.hidden = !utilityToggle.checked;
  });

  // Optional provider failover backup (fast-fail on 401/403/429/5xx)
  const failoverToggle = el('input', {
    type: 'checkbox',
    id: 'failover-model-enabled',
    checked: Boolean(failover.enabled),
    disabled: isDemo,
  });
  const failoverPresetSelect = el(
    'select',
    { id: 'failover-preset-select', name: 'failoverPreset', disabled: isDemo },
    ...presets
      .filter((p) => p.provider !== 'mock' && p.provider !== 'ollama')
      .map((p) => el('option', { value: p.id, text: p.label, selected: p.id === primaryFailover.preset })),
  );
  const failoverBaseUrlInput = el('input', {
    id: 'failover-base-url-input',
    name: 'failoverBaseUrl',
    type: 'url',
    value: primaryFailover.baseUrl || '',
    placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    disabled: isDemo,
  });
  const failoverModelInput = el('input', {
    id: 'failover-model-name-input',
    name: 'failoverModel',
    type: 'text',
    value: primaryFailover.model || '',
    placeholder: '例如 qwen-plus / glm-4-plus',
    disabled: isDemo,
  });
  const failoverApiKeyInput = el('input', {
    id: 'failover-api-key-input',
    name: 'failoverApiKey',
    type: 'password',
    autocomplete: 'new-password',
    disabled: isDemo,
    placeholder: primaryFailover.hasApiKey
      ? `已保存（${primaryFailover.apiKeyHint || '••••'}），留空不变`
      : '填入备用 API Key',
  });
  const failoverKeyWarn = el('p', {
    class: 'model-key-warn mail-form-wide',
    hidden: true,
    text: '已切换备用服务商，留空会继续使用旧服务商的密钥，请填入新服务商的 API Key。',
  });
  const updateFailoverKeyWarn = () => {
    const changed = Boolean(primaryFailover.hasApiKey) && failoverPresetSelect.value !== primaryFailover.preset;
    failoverKeyWarn.hidden = !(changed && !failoverApiKeyInput.value.trim());
  };
  failoverPresetSelect.addEventListener('change', () => {
    const picked = presets.find((p) => p.id === failoverPresetSelect.value);
    if (picked) {
      if (picked.baseUrl !== undefined) failoverBaseUrlInput.value = picked.baseUrl;
      if (picked.defaultModel !== undefined) failoverModelInput.value = picked.defaultModel;
    }
    updateFailoverKeyWarn();
  });
  failoverApiKeyInput.addEventListener('input', updateFailoverKeyWarn);
  const failoverGrid = el(
    'div',
    { class: 'mail-form-grid', hidden: !failover.enabled },
    el('label', {}, '备用服务商', failoverPresetSelect),
    el('label', {}, '备用模型', failoverModelInput),
    el('label', {}, '接口地址', failoverBaseUrlInput),
    el('label', {}, 'API Key', failoverApiKeyInput),
    failoverKeyWarn,
  );
  failoverToggle.addEventListener('change', () => {
    failoverGrid.hidden = !failoverToggle.checked;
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
          ? `连接正常 · ${pf.model || pf.provider}（${pf.latencyMs ?? 0} ms）`
          : `连接失败：${errMsg || pf?.error || '请检查地址、模型和 Key'}`,
      }),
    );
    const metaParts = [];
    if (pf?.checkedAt) metaParts.push(`检查于 ${formatLocalTime(pf.checkedAt)}`);
    if (schemaValid === true) metaParts.push('输出格式正常');
    if (pf?.inputTokens || pf?.outputTokens) metaParts.push(`用量 输入 ${pf.inputTokens} / 输出 ${pf.outputTokens}`);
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
    disabled: isDemo,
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
    disabled: isDemo,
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
            utility: utilityToggle.checked
              ? {
                  enabled: true,
                  provider: utilityProviderSelect.value,
                  baseUrl: utilityBaseUrlInput.value.trim(),
                  model: utilityModelInput.value.trim(),
                  ...(utilityApiKeyInput.value.trim() ? { apiKey: utilityApiKeyInput.value.trim() } : {}),
                }
              : { enabled: false },
            failover: failoverToggle.checked
              ? {
                  enabled: true,
                  providers: [
                    {
                      preset: failoverPresetSelect.value,
                      provider: (presets.find((p) => p.id === failoverPresetSelect.value)?.provider) || 'openai',
                      baseUrl: failoverBaseUrlInput.value.trim(),
                      model: failoverModelInput.value.trim(),
                      ...(failoverApiKeyInput.value.trim() ? { apiKey: failoverApiKeyInput.value.trim() } : {}),
                    },
                  ],
                }
              : { enabled: false, providers: [] },
          };
          await apiFetch('/api/v1/model/settings', {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          showToast('模型已保存，立即生效');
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
        el('h3', { text: 'AI 模型' }),
        el('p', {
          text: isDemo
            ? '样例模式仅演示，切回真实工作区后保存生效。'
            : '支持云端模型或本机 Ollama，密钥仅存本机，保存即生效。',
        }),
      ),
      el('span', {
        class: `status-badge ${primary.provider === 'mock' ? 'tone-neutral' : 'tone-green'}`,
        text: settings.source === 'saved' ? `已启用 · ${primary.model || primary.provider}` : `默认 · ${primary.provider}`,
      }),
    ),
    el('div', { class: 'mail-form-grid' },
      presetLabel,
      el('label', {}, '模型', modelNameInput),
      providerLabel,
      baseUrlLabel,
      apiKeyLabel,
      presetHint,
    ),
    el('details', { class: 'model-review-details', open: Boolean(utility.enabled) },
      el('summary', { text: '省钱分流（可选）' }),
      el('label', { class: 'sync-toggle-label' },
        utilityToggle,
        el('span', { text: '提取原文时用便宜快模型，汇总与复核仍用主模型' }),
      ),
      utilityGrid,
    ),
    el('details', { class: 'model-review-details', open: Boolean(failover.enabled) },
      el('summary', { text: '故障备用模型（可选）' }),
      el('label', { class: 'sync-toggle-label' },
        failoverToggle,
        el('span', { text: '主模型限流或报错时自动切换备用模型（本机 Ollama 除外）' }),
      ),
      failoverGrid,
    ),
    el('details', { class: 'model-review-details', open: Boolean(review.enabled) },
      el('summary', { text: '独立复核模型（可选）' }),
      el('label', { class: 'sync-toggle-label' },
        reviewToggle,
        el('span', { text: '重要事项改用更强模型单独复核' }),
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
          el('h3', { text: 'MCP 只读接入' }),
          el('p', { text: '让 Claude Desktop、Cursor 只读查看你的简报，不暴露邮箱和群聊密码。' }),
        ),
        el('span', { class: 'status-badge tone-green', text: '只读 · 可撤权' }),
      ),
      el('ul', { class: 'mcp-guardrails-list' },
        ...(data.guardrails || []).map((item) => el('li', {
          text: String(item)
            .replace(/\s*（readOnly \+ PRAGMA query_only = ON）/g, '')
            .replace(/\s*（BRIEFDESK_MCP_ALLOWED_SOURCE_IDS）/g, '')
            .replace(/\s*（mcp-audit\.jsonl）/g, ''),
        })),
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
      text: '生成受限配置',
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
            ? '已恢复全部来源'
            : `已限制为 ${res.scopedConnectionCount} 个来源（${res.scopedSourceCount} 条原文）`;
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
            el('h3', { text: '限制可读来源' }),
            el('p', { text: '只勾选允许外部读取的渠道，生成受限配置。' }),
          ),
          genBtn,
        ),
        scopeGrid,
        el('div', { class: 'mcp-scope-footer' },
          el('label', { class: 'sync-toggle-label' },
            auditCheckbox,
            el('span', { text: '记录只读访问日志（可在「安全记录」查看）' }),
          ),
          scopeStatus,
        ),
      ),
    );
  }

  const mcpCopyLabel = el('span', { text: '复制配置' });
  const mcpCopyBtn = el('button', {
    type: 'button',
    class: 'btn-primary btn-sm icon-label',
    id: 'mcp-copy-config-btn',
    onClick: async () => {
      await copyText(currentConfigText, '已复制 MCP 配置');
      mcpCopyLabel.textContent = '已复制';
      setTimeout(() => {
        if (mcpCopyLabel.isConnected) mcpCopyLabel.textContent = '复制配置';
      }, 1800);
    },
  }, svgIcon('i-copy', 14, 14), mcpCopyLabel);

  body.appendChild(
    el('section', { class: 'mcp-setup-card' },
      el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '客户端配置' }),
          el('p', { text: '复制到 Claude Desktop 或 Cursor 的 MCP 配置文件即可，全程只读。' }),
        ),
        mcpCopyBtn,
      ),
      el('ul', { class: 'mcp-path-hints' },
        el('li', {}, 'Claude Desktop (macOS): ', el('code', { text: '~/Library/Application Support/Claude/claude_desktop_config.json' })),
        el('li', {}, 'Cursor: ', el('code', { text: '~/.cursor/mcp.json' })),
      ),
      codeBlock,
    ),
  );

  body.appendChild(
    el('section', { class: 'mcp-setup-card' },
      el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '4 个只读工具' }),
          el('p', { text: '仅开放查询，不能代发消息或改数据。' }),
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
  guardrail: '内容拦截',
  access: '权限与设备',
  mcp: 'MCP 访问',
  config: '配置变更',
};

const AUDIT_SEVERITY_META = {
  block: { label: '已拦截', tone: 'tone-error' },
  warn: { label: '需核实', tone: 'tone-gold' },
  info: { label: '记录', tone: 'tone-neutral' },
};

const AUDIT_ACTOR_LABELS = {
  pipeline: '简报审核',
  mcp: '外部 MCP',
  user: '用户',
  admin: '管理员',
  system: '系统',
};

export function renderAuditTrailView(body, { state, refreshAuditEvents }) {
  const data = state.governance.auditData;
  const activeCat = state.governance.auditCategory || 'all';
  if (!data) {
    body.appendChild(el('p', { class: 'gov-meta', text: '正在加载安全记录…' }));
    return;
  }

  const s = data.summary || {};
  body.appendChild(
    el('section', { class: 'audit-kpi-grid', 'aria-label': '安全记录概览' },
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '规则拦截' }),
        el('strong', { class: 'audit-kpi-value', text: String(s.guardrailBlocks ?? 0) }),
        el('small', { text: `共 ${s.judgmentRuns ?? 0} 次分析` }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '复核拦截' }),
        el('strong', { class: 'audit-kpi-value', text: `${s.reviewerRevisions ?? 0} / ${s.pendingVerifications ?? 0}` }),
        el('small', { text: '复核修正 / 标待核实' }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: '已撤权 / 已撤回' }),
        el('strong', { class: 'audit-kpi-value', text: `${s.revokedConnections ?? 0} / ${s.retractedSources ?? 0}` }),
        el('small', { text: '来源撤权 / 消息撤回' }),
      ),
      el('article', { class: 'audit-kpi-card' },
        el('span', { class: 'audit-kpi-label', text: 'MCP 读取' }),
        el('strong', { class: 'audit-kpi-value', text: String(s.mcpCallsTotal ?? 0) }),
        el('small', { text: s.mcpCallsDenied ? `拦截 ${s.mcpCallsDenied} 次越权` : `已配对 ${s.activeSessions ?? 0} 台设备` }),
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
        el('span', { text: '暂无安全记录。内容拦截、来源撤权、改配置或 MCP 访问都会记录在这里。' }),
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
