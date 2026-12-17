import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPlainFallbackSummary } from '../src/plain-summary.mjs';

const JARGON = [
  'feishu',
  '汇总了来自',
  '原文出处',
  '跨渠道',
  '缺少已发送邮件记录',
  '回复状态待确认',
  '查看判断依据中的全部原文记录',
  '核对最新沟通记录并决定下一步',
];

function assertPlain(card) {
  for (const field of ['title', 'summary', 'recommendation', 'strategy', 'nextStep']) {
    assert.equal(typeof card[field], 'string', field);
    assert.ok(card[field].trim().length > 0, field);
    for (const phrase of JARGON) {
      assert.equal(card[field].includes(phrase), false, `${field} contains ${phrase}`);
    }
  }
}

test('plain fallback explains a Feishu document link instead of emitting internal template jargon', () => {
  const card = buildPlainFallbackSummary({
    sources: [{
      channel: 'feishu',
      sender: '示例联系人',
      text: 'https://example.feishu.cn/wiki/AbCdEf',
    }],
    personName: '示例联系人',
  });
  assertPlain(card);
  assert.match(card.summary, /飞书/);
  assert.match(card.summary, /文档链接/);
  assert.match(card.nextStep, /右侧/);
});

test('plain fallback includes a short message preview and human-readable channel', () => {
  const card = buildPlainFallbackSummary({
    sources: [{
      channel: 'feishu',
      text: '请周五前反馈报价单版本，并确认联系人。',
    }],
    personName: '示例联系人',
  });
  assertPlain(card);
  assert.match(card.summary, /请周五前反馈报价单版本/);
  assert.match(card.summary, /飞书/);
});

test('plain fallback describes multiple messages and mixed channels without assuming missing email records', () => {
  const card = buildPlainFallbackSummary({
    sources: [
      { channel: 'email', text: '请把最新报价单发给我。' },
      { channel: 'feishu', text: '报价单里的交付时间需要确认。' },
    ],
    personName: '示例联系人',
  });
  assertPlain(card);
  assert.match(card.summary, /邮件、飞书/);
  assert.match(card.summary, /2 条消息/);
  assert.equal(card.unknowns.join(' ').includes('邮件记录'), false);
});

test('unconfirmed identity and public sources also receive plain-language guidance', () => {
  const identityCard = buildPlainFallbackSummary({
    sources: [{ channel: 'feishu', text: '示例消息' }],
    personName: '示例联系人',
    identityConfirmed: false,
    pendingSuggestionCount: 2,
  });
  assertPlain(identityCard);
  assert.match(identityCard.recommendation, /先确认示例联系人的账号身份/);

  const publicCard = buildPlainFallbackSummary({
    sources: [{ channel: 'public', text: '公司发布业绩预告' }],
    personName: '示例联系人',
  });
  assertPlain(publicCard);
  assert.match(publicCard.summary, /公开信息/);
});
