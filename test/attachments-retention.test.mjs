import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createDingTalkCollector } from '../src/collectors/dingtalk-collector.mjs';
import { createFeishuCollector } from '../src/collectors/feishu-collector.mjs';
import { parseRawEmail } from '../src/collectors/imap-collector.mjs';
import { parseGraphMessage } from '../src/collectors/msgraph-collector.mjs';
import { createStore } from '../src/db/store.mjs';
import { pruneExpiredMedia, writeMediaAttachment } from '../src/db/vault.mjs';
import {
  extractAttachmentText,
  extractPdfPlainText,
  isLikelyPlainTextBuffer,
  truncateHeadTail,
} from '../src/lib/attachment-parser.mjs';

function createTempDir(prefix = 'briefdesk-att-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSimplePdf(streamText, { flate = false, encrypted = false } = {}) {
  const rawStream = Buffer.from(streamText, 'latin1');
  const body = flate ? deflateSync(rawStream) : rawStream;
  const header = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${body.length}${flate ? ' /Filter /FlateDecode' : ''}${encrypted ? ' /Encrypt 9 0 R' : ''} >>\nstream\n`,
    'latin1',
  );
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  return Buffer.concat([header, body, footer]);
}

function toUtf16BeHex(str) {
  let hex = 'FEFF';
  for (let i = 0; i < str.length; i += 1) {
    hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return hex;
}

test('Attachment parser extracts PDF (FlateDecode + UTF-16BE CJK), HTML, CSV, sniffed text, rejects binaries/encrypted PDFs, and truncates head+tail safely', () => {
  // 1. FlateDecode compressed PDF with literal ASCII + UTF-16BE Chinese text
  const cjkHex = toUtf16BeHex('报价总额 180 万元，有效期至 12 月 31 日');
  const pdfBuf = makeSimplePdf(`BT /F1 12 Tf (Contract Summary) Tj T* <${cjkHex}> Tj ET`, { flate: true });
  const pdfRes = extractAttachmentText({
    buffer: pdfBuf,
    filename: 'quote.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.format, 'pdf');
  assert.ok(pdfRes.text.includes('Contract Summary'));
  assert.ok(pdfRes.text.includes('报价总额 180 万元'));

  // 2. Encrypted PDF & image-only PDF honestly fail
  const encPdf = makeSimplePdf('BT (Secret) Tj ET', { encrypted: true });
  assert.equal(extractPdfPlainText(encPdf).reason, 'pdf_encrypted_not_auto_parsed');
  const emptyPdf = makeSimplePdf('q 100 0 0 100 0 0 cm /Im0 Do Q', { flate: false });
  assert.equal(extractPdfPlainText(emptyPdf).reason, 'pdf_no_extractable_text_or_scanned');

  // 3. HTML & CSV
  const htmlRes = extractAttachmentText({
    buffer: Buffer.from('<html><head><style>body{color:red}</style></head><body><h1>条款修订</h1><p>交付期：周五 18:00</p></body></html>'),
    filename: 'notice.html',
    contentType: 'text/html',
  });
  assert.equal(htmlRes.ok, true);
  assert.equal(htmlRes.format, 'html');
  assert.ok(htmlRes.text.includes('条款修订'));
  assert.ok(htmlRes.text.includes('交付期：周五 18:00'));
  assert.ok(!htmlRes.text.includes('color:red'));

  const csvRes = extractAttachmentText({
    buffer: Buffer.from('项目,金额,截止日\nAtlas,200万,2026-12-25\n'),
    filename: 'budget.csv',
    contentType: 'text/csv',
  });
  assert.equal(csvRes.ok, true);
  assert.equal(csvRes.format, 'csv');
  assert.ok(csvRes.text.includes('Atlas,200万,2026-12-25'));

  // 4. Unknown extension plain-text sniffing vs binary rejection
  const makefileRes = extractAttachmentText({
    buffer: Buffer.from('all:\n\tnpm test\n'),
    filename: 'Makefile',
    contentType: 'application/octet-stream',
  });
  assert.equal(makefileRes.ok, true);
  assert.equal(isLikelyPlainTextBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])), false);
  const zipRes = extractAttachmentText({
    buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]),
    filename: 'archive.bin',
    contentType: 'application/octet-stream',
  });
  assert.equal(zipRes.ok, false);
  assert.equal(zipRes.reason, 'binary_attachment_not_auto_parsed');

  // 5. Head/tail truncation preserves BOTH opening header and closing totals/signatures
  const headText = 'HEAD_OPENING_CLAUSE: 甲方确认采购方案。';
  const middleFiller = '中间条款详情重复内容，'.repeat(800);
  const tailText = 'TAIL_CLOSING_SIGNATURE: 最终总价人民币 320 万元，请于周五前签字确认。';
  const truncated = truncateHeadTail(`${headText}\n${middleFiller}\n${tailText}`, 1024);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.includes('HEAD_OPENING_CLAUSE'));
  assert.ok(truncated.text.includes('TAIL_CLOSING_SIGNATURE'));
  assert.ok(truncated.text.includes('已保留头尾'));
  assert.ok(Buffer.byteLength(truncated.text, 'utf8') <= 1080);
});

test('IMAP & MS Graph collectors parse real PDF/HTML/CSV attachments while honestly keeping binary attachments unparsed', () => {
  const realPdf = makeSimplePdf('BT /F1 12 Tf (Term Sheet v3: Discount 12 percent) Tj ET', { flate: true });
  const fakeXlsx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03]);

  const rawEml = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Term Sheet v3',
    'Date: Mon, 21 Dec 2026 09:00:00 +0800',
    'Message-ID: <ts-v3@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="bnd_att"',
    '',
    '--bnd_att',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '请查收附件中的最新条款 PDF 与测算表。',
    '--bnd_att',
    'Content-Type: application/pdf; name="TermSheet_v3.pdf"',
    'Content-Disposition: attachment; filename="TermSheet_v3.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    realPdf.toString('base64'),
    '--bnd_att',
    'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="Model.xlsx"',
    'Content-Disposition: attachment; filename="Model.xlsx"',
    'Content-Transfer-Encoding: base64',
    '',
    fakeXlsx.toString('base64'),
    '--bnd_att--',
  ].join('\r\n');

  const imapParsed = parseRawEmail(rawEml);
  assert.ok(imapParsed.text.includes('Term Sheet v3: Discount 12 percent'));
  const pdfAtt = imapParsed.attachments.find((a) => a.filename === 'TermSheet_v3.pdf');
  const xlsxAtt = imapParsed.attachments.find((a) => a.filename === 'Model.xlsx');
  assert.equal(pdfAtt.parsed, true);
  assert.equal(pdfAtt.status, 'parsed');
  assert.equal(xlsxAtt.parsed, false);
  assert.equal(xlsxAtt.status, 'unparsed');

  const graphParsed = parseGraphMessage(
    {
      id: 'graph_msg_1',
      subject: 'Graph PDF Test',
      body: { contentType: 'text', content: '见附件' },
      from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
      receivedDateTime: '2026-12-21T01:00:00Z',
    },
    {
      rawAttachments: [
        {
          id: 'att_pdf',
          name: 'TermSheet_v3.pdf',
          contentType: 'application/pdf',
          size: realPdf.length,
          contentBytes: realPdf.toString('base64'),
        },
        {
          id: 'att_xlsx',
          name: 'Model.xlsx',
          contentType: 'application/octet-stream',
          size: fakeXlsx.length,
          contentBytes: fakeXlsx.toString('base64'),
        },
      ],
    },
  );
  assert.ok(graphParsed.text.includes('Term Sheet v3: Discount 12 percent'));
  assert.equal(graphParsed.attachments.find((a) => a.filename === 'TermSheet_v3.pdf').parsed, true);
  assert.equal(graphParsed.attachments.find((a) => a.filename === 'Model.xlsx').parsed, false);
});

test('Feishu & DingTalk persist downloaded attachments to vault/media, extract text, and pruneExpiredMedia honors retentionDays', async () => {
  const dir = createTempDir();
  const vaultDir = join(dir, 'vault');
  const store = createStore({ dbPath: ':memory:', vaultDir });
  const csvBytes = Buffer.from('阶段,交付物,负责人\nPhase1,架构评审,张伟\n', 'utf8');

  try {
    // 1. Feishu collector downloads & parses file attachment
    const feishu = createFeishuCollector({
      store,
      client: {
        async getChatInfo() {
          return { name: '项目交付群', chat_mode: 'group' };
        },
        async readHistory() {
          return { messages: [], partial: false, pagesFetched: 1 };
        },
      },
      chats: {
        oc_file_1: { connectionId: 'conn_fs_file', displayName: '项目交付群' },
      },
      downloadAttachment: async () => ({ buffer: csvBytes, contentType: 'text/csv' }),
    });

    const fsRes = await feishu.handleRealtimeEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' }, sender_name: '张伟' },
      message: {
        message_id: 'om_file_csv_1',
        chat_id: 'oc_file_1',
        msg_type: 'file',
        create_time: String(Date.now()),
        content: JSON.stringify({ file_key: 'fk_csv_1', file_name: 'plan.csv' }),
      },
    });
    assert.equal(fsRes.ok, true);
    const fsLoaded = await store.loadSourceVersionsForPersonOrIds({
      sourceVersionIds: [fsRes.ingestResult.sources[0].id],
    });
    assert.ok(fsLoaded[0].text.includes('Phase1,架构评审,张伟'));
    assert.equal(fsLoaded[0].metadata.attachments[0].parsed, true);
    assert.ok(fsLoaded[0].metadata.attachments[0].mediaPath.startsWith('media/feishu_oc_file_1/'));
    assert.ok(existsSync(join(vaultDir, fsLoaded[0].metadata.attachments[0].mediaPath)));

    // 2. DingTalk collector downloads & parses file attachment
    const dt = createDingTalkCollector({
      store,
      connectionConfig: {
        id: 'conn_dt_file',
        displayName: '钉钉交付群',
        auth: { clientId: 'cid', clientSecret: 'csec' },
      },
      downloadAttachment: async () => ({ buffer: csvBytes, contentType: 'text/csv' }),
    });
    const dtRes = await dt.handleStreamMessage({
      msgId: 'dt_file_1',
      conversationId: 'cid_file_1',
      conversationType: '2',
      conversationTitle: '钉钉交付群',
      senderStaffId: 'staff_1',
      senderNick: '李明',
      createAt: Date.now(),
      msgtype: 'file',
      content: { fileName: 'plan.csv', downloadCode: 'dl_csv_1' },
    });
    assert.equal(dtRes.ok, true);
    assert.equal(dtRes.coverageGaps.length, 0);
    const dtLoaded = await store.loadSourceVersionsForPersonOrIds({
      sourceVersionIds: [dtRes.ingestResult.sources[0].id],
    });
    assert.ok(dtLoaded[0].text.includes('Phase1,架构评审,张伟'));
    assert.equal(dtLoaded[0].metadata.attachments[0].parsed, true);

    // 3. Retention cleanup: retentionDays=0 disables pruning; >0 deletes only expired files & empty session dirs
    const oldSaved = await writeMediaAttachment(vaultDir, {
      channel: 'dingtalk',
      scopeId: 'old_session',
      filename: 'expired.txt',
      content: Buffer.from('old attachment'),
    });
    const oldTimeSec = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
    utimesSync(oldSaved.fullPath, oldTimeSec, oldTimeSec);

    const noop = await pruneExpiredMedia(vaultDir, { retentionDays: 0 });
    assert.equal(noop.disabled, true);
    assert.ok(existsSync(oldSaved.fullPath));

    const pruned = await pruneExpiredMedia(vaultDir, { retentionDays: 30 });
    assert.equal(pruned.deletedFiles, 1);
    assert.equal(pruned.removedDirs, 1);
    assert.equal(existsSync(oldSaved.fullPath), false);
    assert.equal(existsSync(join(vaultDir, fsLoaded[0].metadata.attachments[0].mediaPath)), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
