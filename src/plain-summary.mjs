import { extractFeishuDocumentLinks, normalizeSourceDisplayText } from './shared/source-display.mjs';

const CHANNEL_NAMES = {
  email: '邮件',
  feishu: '飞书',
  wecom: '企业微信',
  msgraph: 'Microsoft 365',
  public: '公开信源',
};

function channelName(channel) {
  return CHANNEL_NAMES[channel] || '消息';
}

function documentLinkName(link) {
  if (link.label === '飞书知识库页面' || link.label === '飞书文档') return '飞书文档链接';
  return `${link.label}链接`;
}

function concisePreview(text, maxLength = 56) {
  const compact = String(text || '')
    .replace(/https?:\/\/\S+/giu, '链接')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!compact) return '';
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function inspectSource(source) {
  const text = normalizeSourceDisplayText(source?.text || '').trim();
  const links = extractFeishuDocumentLinks(text);
  return {
    channel: source?.channel || '',
    text,
    links,
    onlyDocumentLink: links.length === 1 && text === links[0].url,
  };
}

export function buildPlainFallbackSummary({
  sources = [],
  personName = '联系人',
  projectName = '',
  identityConfirmed = true,
  pendingSuggestionCount = 0,
} = {}) {
  const safeSources = Array.isArray(sources) ? sources : [];
  const name = String(personName || '').trim() || '联系人';
  const channelLabels = [...new Set(safeSources.map((source) => channelName(source?.channel)))];
  const channelText = channelLabels.join('、') || '消息';
  const count = safeSources.length;
  const card = {
    title: '',
    summary: '',
    person: name,
    project: String(projectName || '').trim() || '未分类项目',
    customerDeadline: null,
    suggestedFollowupTime: null,
    replyStatus: null,
    hasExternalCommitment: false,
    conflictNotes: [],
    unknowns: [],
    recommendation: '',
    strategy: '',
    nextStep: '',
    riskTriggers: [],
    citations: [],
  };

  if (!identityConfirmed) {
    return {
      ...card,
      title: `待核实 · 确认${name}的账号身份`,
      summary: `收到${channelText}消息，但${name}的账号身份还没有确认。请先确认这些账号是否属于同一个人，再继续处理。`,
      unknowns: [
        pendingSuggestionCount > 0
          ? `账号身份尚未确认，还有 ${pendingSuggestionCount} 条身份关联等待确认。`
          : '账号身份尚未确认。',
      ],
      recommendation: `先确认${name}的账号身份，再决定是否需要回复。`,
      strategy: '身份确认前，先查看原文，不合并不同渠道的联系人。',
      nextStep: '打开「客户跟进」中的身份确认，确认或跳过这条建议。',
      riskTriggers: ['identity_ambiguity'],
    };
  }

  if (safeSources.length > 0 && safeSources.every((source) => source?.channel === 'public')) {
    return {
      ...card,
      title: `待跟进 · 查看与${name}相关的公开信息`,
      summary: `已收到 ${count} 条与${name}相关的公开信息。请先查看原文，再判断是否有值得跟进的内容。`,
      recommendation: `先浏览这些公开信息，再判断是否需要跟进。`,
      strategy: '只把原文明确写出的事实作为判断依据，不补写没有出现的信息。',
      nextStep: '打开右侧原文查看完整内容，再选择下一步。',
      unknowns: ['这些公开信息是否需要进一步跟进，还需要你查看后确认。'],
    };
  }

  if (count === 0) {
    return {
      ...card,
      title: `待跟进 · 查看${name}的相关消息`,
      summary: `目前还没有读到${name}的消息原文，暂时无法给出处理建议。`,
      recommendation: `先确认消息是否已经同步成功，再决定下一步。`,
      strategy: '没有原文时，不猜测消息内容。',
      nextStep: '查看右侧来源状态，确认同步是否正常。',
      unknowns: ['暂时没有可查看的消息原文。'],
    };
  }

  const inspected = safeSources.map(inspectSource);
  if (count === 1 && inspected[0].onlyDocumentLink) {
    const linkName = documentLinkName(inspected[0].links[0]);
    return {
      ...card,
      title: `待跟进 · 查看${name}发来的飞书文档`,
      summary: `${name}在${channelText}发来一个${linkName}。这条消息暂时没有其他文字说明，请先打开文档看看内容，再决定是否需要回复。`,
      recommendation: `先打开${name}发来的文档看看内容，再决定是否需要回复。`,
      strategy: '如果需要回复，先结合文档内容和已有沟通写清结论。',
      nextStep: '在右侧打开原文，看完后再选择下一步。',
      unknowns: ['文档里的具体内容还没有整理，暂时不能确定是否需要回复。'],
    };
  }

  if (count === 1 && inspected[0].links.length > 0) {
    const linkName = documentLinkName(inspected[0].links[0]);
    const preview = concisePreview(inspected[0].text);
    return {
      ...card,
      title: `待跟进 · 查看${name}的新消息`,
      summary: `${name}在${channelText}发来一条带${linkName}的消息：“${preview}”`,
      recommendation: `先阅读${name}发来的消息并打开文档，再决定是否需要回复。`,
      strategy: '如果需要回复，先确认消息里的问题和时间要求。',
      nextStep: '打开右侧原文查看完整消息和文档，再选择下一步。',
      unknowns: ['还没有判断这条消息是否需要回复。'],
    };
  }

  if (count === 1) {
    const preview = concisePreview(inspected[0].text);
    return {
      ...card,
      title: `待跟进 · 查看${name}的新消息`,
      summary: preview
        ? `${name}在${channelText}发来一条消息：“${preview}”`
        : `${name}在${channelText}发来一条新消息。`,
      recommendation: `先阅读${name}发来的消息，再决定是否需要回复。`,
      strategy: '如果需要回复，先确认消息里的问题和时间要求。',
      nextStep: '打开右侧完整原文，再选择下一步。',
      unknowns: ['还没有判断这条消息是否需要回复。'],
    };
  }

  if (inspected.every((entry) => entry.onlyDocumentLink)) {
    return {
      ...card,
      title: `待跟进 · 查看${name}发来的 ${count} 份文档`,
      summary: `${name}在${channelText}发来了 ${count} 个文档链接，暂时没有其他文字说明。请先查看这些文档，再决定下一步。`,
      recommendation: `先打开${name}发来的文档看看内容，再决定是否需要回复。`,
      strategy: '如果需要回复，先结合文档内容和已有沟通写清结论。',
      nextStep: '在右侧打开原文，看完后再选择下一步。',
      unknowns: ['文档里的具体内容还没有整理，暂时不能确定是否需要回复。'],
    };
  }

  return {
    ...card,
    title: `待跟进 · 查看${name}的 ${count} 条消息`,
    summary: `${name}在${channelText}发来 ${count} 条消息。请先查看完整内容，再决定是否需要回复或继续跟进。`,
    recommendation: `先看${name}最近发来的几条消息，再决定下一步。`,
    strategy: '先了解每条消息的内容和先后关系，再安排回复或跟进。',
    nextStep: '打开右侧完整原文，再选择下一步。',
    unknowns: ['还没有判断这些消息是否需要回复。'],
  };
}
