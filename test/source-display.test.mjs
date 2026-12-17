import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  describeFeishuDocumentLink,
  extractFeishuDocumentLinks,
  normalizeSourceDisplayText,
} from '../src/server/ui/source-display.mjs';
import { buildApp } from '../src/server/app.mjs';

test('source display unwraps simple copied paragraph markup without touching ordinary text', () => {
  assert.equal(
    normalizeSourceDisplayText('<p>https://ocnjuol2mz93.feishu.cn/wiki/RfPIwppgEiJHk0k7xCKc6dYhnCb?from=auth_notice&amp;hash=8c9e</p>'),
    'https://ocnjuol2mz93.feishu.cn/wiki/RfPIwppgEiJHk0k7xCKc6dYhnCb?from=auth_notice&hash=8c9e',
  );
  assert.equal(
    normalizeSourceDisplayText('<p>第一段</p><p>第二行<br>续行</p>'),
    '第一段\n\n第二行\n续行',
  );
  assert.equal(normalizeSourceDisplayText('正文里的 <p> 示例保持原样'), '正文里的 <p> 示例保持原样');
  assert.equal(normalizeSourceDisplayText('<p>正文<script>alert(1)</script></p>'), '<p>正文<script>alert(1)</script></p>');
});

test('source display recognizes Feishu knowledge-base links as clickable document cards', () => {
  const text = normalizeSourceDisplayText(
    '<p>https://ocnjuol2mz93.feishu.cn/wiki/RfPIwppgEiJHk0k7xCKc6dYhnCb?from=auth_notice&hash=8c9e</p>',
  );
  assert.deepEqual(extractFeishuDocumentLinks(text), [{
    url: 'https://ocnjuol2mz93.feishu.cn/wiki/RfPIwppgEiJHk0k7xCKc6dYhnCb?from=auth_notice&hash=8c9e',
    label: '飞书知识库页面',
    host: 'ocnjuol2mz93.feishu.cn',
  }]);
});

test('source display ignores spoofed hosts and non-document Feishu pages', () => {
  assert.deepEqual(extractFeishuDocumentLinks('https://feishu.cn.evil.example/wiki/abc'), []);
  assert.deepEqual(extractFeishuDocumentLinks('https://ocnjuol2mz93.feishu.cn/messenger/abc'), []);
});

test('source display deduplicates document links and trims trailing prose punctuation', () => {
  const url = 'https://example.feishu.cn/docx/AbCdEf';
  const links = extractFeishuDocumentLinks(`${url}。参考：${url}，${url}`);
  assert.deepEqual(links, [{
    url,
    label: '飞书文档',
    host: 'example.feishu.cn',
  }]);
});

test('source display describes route kind and node token for metadata lookup', () => {
  assert.deepEqual(
    describeFeishuDocumentLink('https://example.feishu.cn/wiki/Node_123?from=auth_notice'),
    {
      url: 'https://example.feishu.cn/wiki/Node_123?from=auth_notice',
      label: '飞书知识库页面',
      host: 'example.feishu.cn',
      kind: 'wiki',
      token: 'Node_123',
    },
  );
  assert.equal(describeFeishuDocumentLink('https://example.feishu.cn/docx/Doc456').kind, 'docx');
  assert.equal(describeFeishuDocumentLink('https://example.feishu.cn/docs/LegacyDoc').kind, 'docs');
  assert.equal(describeFeishuDocumentLink('https://example.feishu.cn/messenger/not-a-doc'), null);
});

test('source display helper is served to the browser client', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-source-display-'));
  const app = buildApp({ vaultDir: dir, requireAuth: false, logger: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/ui/source-display.mjs' });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /javascript/);
    assert.match(res.body, /extractFeishuDocumentLinks/);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
