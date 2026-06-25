const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeHeaderValue,
  encodeMimeHeader,
  encodeAddressList,
  chunkBase64,
  buildRawMessage,
  extractBodyAndAttachments,
  mapWithConcurrency,
} = require('../server/gmail');

describe('sanitizeHeaderValue', () => {
  test('CRLFを除去してヘッダーインジェクションを防ぐ', () => {
    const injected = 'Subject\r\nBcc: attacker@example.com';
    assert.equal(sanitizeHeaderValue(injected).includes('\r'), false);
    assert.equal(sanitizeHeaderValue(injected).includes('\n'), false);
  });

  test('前後の空白を取り除く', () => {
    assert.equal(sanitizeHeaderValue('  hello  '), 'hello');
  });
});

describe('encodeMimeHeader', () => {
  test('ASCIIのみの値はそのまま返す', () => {
    assert.equal(encodeMimeHeader('Hello World'), 'Hello World');
  });

  test('日本語を含む値はMIMEエンコードする', () => {
    const encoded = encodeMimeHeader('こんにちは');
    assert.match(encoded, /^=\?UTF-8\?B\?.+\?=$/);
  });

  test('改行を含む値は除去してからエンコード判定する', () => {
    const encoded = encodeMimeHeader('件名\r\nX-Injected: evil');
    assert.equal(encoded.includes('\r'), false);
    assert.equal(encoded.includes('\n'), false);
  });
});

describe('encodeAddressList', () => {
  test('表示名のみMIMEエンコードしアドレス部はそのまま残す', () => {
    const result = encodeAddressList('田中太郎 <tanaka@example.com>');
    assert.match(result, /^=\?UTF-8\?B\?.+\?= <tanaka@example\.com>$/);
  });

  test('表示名がないアドレスはそのまま通す', () => {
    assert.equal(encodeAddressList('plain@example.com'), 'plain@example.com');
  });

  test('複数アドレスをカンマ区切りで処理する', () => {
    const result = encodeAddressList('a@example.com, b@example.com');
    assert.equal(result, 'a@example.com, b@example.com');
  });
});

describe('chunkBase64', () => {
  test('76文字ごとに改行を挿入する', () => {
    const base64 = 'A'.repeat(200);
    const chunked = chunkBase64(base64);
    const lines = chunked.split('\r\n');
    assert.ok(lines.length > 1);
    lines.slice(0, -1).forEach((line) => assert.equal(line.length, 76));
  });
});

function headerLinesOf(decodedRaw) {
  return decodedRaw.split('\r\n\r\n')[0].split('\r\n');
}

describe('buildRawMessage', () => {
  test('To/Subjectへのヘッダーインジェクションを許さない（新たな独立ヘッダー行が作られない）', () => {
    const raw = buildRawMessage({
      to: 'victim@example.com\r\nBcc: attacker@example.com',
      subject: '件名\r\nX-Injected: evil',
      body: '本文',
    });
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
    const lines = headerLinesOf(decoded);
    assert.equal(lines.some((line) => /^Bcc:/i.test(line)), false);
    assert.equal(lines.some((line) => /^X-Injected:/i.test(line)), false);
    // CRLFが空白に置換され、1行のToヘッダーに収まっていることを確認する
    assert.equal(lines.filter((line) => /^To:/i.test(line)).length, 1);
  });

  test('添付ファイルがある場合はmultipart/mixedを構築する', () => {
    const raw = buildRawMessage({
      to: 'a@example.com',
      subject: '件名',
      body: '本文',
      attachments: [{ filename: 'test.txt', mimeType: 'text/plain', content: Buffer.from('hello').toString('base64') }],
    });
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
    assert.match(decoded, /Content-Type: multipart\/mixed; boundary="/);
    assert.match(decoded, /Content-Disposition: attachment; filename="test.txt"/);
  });

  test('添付ファイル名に含まれる改行や引用符を無害化する（独立した新規ヘッダーにならない）', () => {
    const raw = buildRawMessage({
      to: 'a@example.com',
      subject: '件名',
      body: '本文',
      attachments: [{ filename: 'evil"\r\nX-Injected: x', mimeType: 'text/plain', content: 'aGVsbG8=' }],
    });
    const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
    const lines = decoded.split('\r\n');
    assert.equal(lines.some((line) => /^X-Injected:/i.test(line)), false);
    assert.equal(decoded.includes('"'), true); // ファイル名を囲むダブルクオート自体は残る
  });
});

describe('extractBodyAndAttachments', () => {
  test('text/plainパートを本文として抽出する', () => {
    const payload = {
      mimeType: 'text/plain',
      body: { data: Buffer.from('hello world').toString('base64') },
    };
    const result = extractBodyAndAttachments(payload);
    assert.equal(result.text, 'hello world');
    assert.equal(result.html, '');
    assert.deepEqual(result.attachments, []);
  });

  test('添付ファイルのメタ情報を収集する', () => {
    const payload = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('本文').toString('base64') } },
        { mimeType: 'image/png', filename: 'photo.png', body: { attachmentId: 'att1', size: 1234 } },
      ],
    };
    const result = extractBodyAndAttachments(payload);
    assert.equal(result.text, '本文');
    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].filename, 'photo.png');
    assert.equal(result.attachments[0].attachmentId, 'att1');
  });

  test('HTMLのみの場合はタグを除去したテキストにフォールバックする', () => {
    const payload = {
      mimeType: 'text/html',
      body: { data: Buffer.from('<p>こんにちは<b>世界</b></p>').toString('base64') },
    };
    const result = extractBodyAndAttachments(payload);
    assert.match(result.text, /こんにちは/);
    assert.equal(result.text.includes('<p>'), false);
  });

  test('script/onerrorなど危険なHTMLはサニタイズされる', () => {
    const payload = {
      mimeType: 'text/html',
      body: { data: Buffer.from('<img src=x onerror="alert(1)"><script>alert(2)</script><p>本文</p>').toString('base64') },
    };
    const result = extractBodyAndAttachments(payload);
    assert.equal(result.html.includes('onerror'), false);
    assert.equal(result.html.includes('<script>'), false);
    assert.match(result.html, /本文/);
  });
});

describe('mapWithConcurrency', () => {
  test('全要素を処理し結果順序を保持する', async () => {
    const items = [1, 2, 3, 4, 5];
    const results = await mapWithConcurrency(items, 2, async (n) => n * 2);
    assert.deepEqual(results, [2, 4, 6, 8, 10]);
  });

  test('同時実行数を超えない', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const items = Array.from({ length: 8 }, (_, i) => i);
    await mapWithConcurrency(items, 3, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 5));
      concurrent--;
    });
    assert.ok(maxConcurrent <= 3);
  });
});
