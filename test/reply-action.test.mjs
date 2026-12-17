import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasReusableSavedDraft,
  hasReplyIntent,
  shouldOfferReplyDraft,
} from '../src/server/ui/reply-action.mjs';

const authorizedEmail = {
  channel: 'email',
  authorized: true,
  availability: 'ok',
  occurredAt: '2026-12-15T09:00:00.000Z',
};

function makeItem({ status = 'published', candidate = {}, evidence = [authorizedEmail], draft = null } = {}) {
  return { status, candidate, evidence, draft };
}

test('reply draft is offered when the next action is explicitly to reply or draft a reply', () => {
  assert.equal(shouldOfferReplyDraft(makeItem({
    candidate: { nextStep: '生成并核对回复草稿后，在原线程回复对方。' },
  })), true);
  assert.equal(shouldOfferReplyDraft(makeItem({
    candidate: { recommendation: '回复客户并确认交付时间。' },
  })), true);
  assert.equal(shouldOfferReplyDraft(makeItem({
    candidate: { nextStep: '核对已发送记录。', replyStatus: 'awaiting_reply' },
  })), true);
});

test('verification-only work items do not show the AI reply action', () => {
  const realShape = makeItem({
    candidate: {
      title: '待跟进 · 联系人（跟进事项）',
      recommendation: '优先核对联系人的最新沟通记录并决定下一步。',
      strategy: '先核查跨渠道原文依据，再在原渠道回复。',
      nextStep: '查看判断依据中的全部原文记录。',
    },
  });
  assert.equal(hasReplyIntent(realShape), false);
  assert.equal(shouldOfferReplyDraft(realShape), false);

  assert.equal(hasReplyIntent(makeItem({
    candidate: { recommendation: '确认是否已回复对方', nextStep: '核对回复状态待确认。' },
  })), false);
});

test('explicit no-reply guidance suppresses the action', () => {
  assert.equal(hasReplyIntent(makeItem({
    candidate: { nextStep: '记录归档，无需回复对方。' },
  })), false);
});

test('reply draft requires a pending item with an authorized replyable source', () => {
  const replyCandidate = { nextStep: '回复客户确认时间。' };
  assert.equal(shouldOfferReplyDraft(makeItem({ candidate: replyCandidate })), true);
  assert.equal(shouldOfferReplyDraft(makeItem({ candidate: replyCandidate, status: 'completed' })), false);
  assert.equal(shouldOfferReplyDraft(makeItem({ candidate: replyCandidate, status: 'muted' })), false);
  assert.equal(shouldOfferReplyDraft(makeItem({ candidate: replyCandidate, status: 'pending_verification' })), false);
  assert.equal(shouldOfferReplyDraft(makeItem({
    candidate: replyCandidate,
    evidence: [{ ...authorizedEmail, authorized: false }],
  })), false);
  assert.equal(shouldOfferReplyDraft(makeItem({
    candidate: replyCandidate,
    evidence: [{ ...authorizedEmail, channel: 'public' }],
  })), false);
});

test('saved usable drafts stay accessible while redacted drafts never do', () => {
  assert.equal(hasReusableSavedDraft(makeItem({ draft: { content: '已保存的草稿' } })), true);
  assert.equal(hasReusableSavedDraft(makeItem({ draft: { content: '受限内容', redacted: true } })), false);
  assert.equal(hasReusableSavedDraft(makeItem({ draft: { content: '' } })), false);
});
