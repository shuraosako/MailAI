const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { generateWithRetry, parseSummaryResponse } = require('../server/ai');

describe('parseSummaryResponse', () => {
  test('正常なJSON応答をそのままパースする', () => {
    const text = '{"gist":"短い要約","conclusion":"結論です","action":"特になし","deadline":"記載なし"}';
    const result = parseSummaryResponse(text);
    assert.equal(result.gist, '短い要約');
    assert.equal(result.conclusion, '結論です');
  });

  test('gistが空文字列の場合はconclusionにフォールバックする', () => {
    const text = '{"gist":"","conclusion":"結論のみあります","action":"特になし","deadline":"記載なし"}';
    const result = parseSummaryResponse(text);
    assert.equal(result.gist, '結論のみあります');
  });

  test('gistキーが存在しない場合もconclusionにフォールバックする', () => {
    const text = '{"conclusion":"結論だけ","action":"特になし","deadline":"記載なし"}';
    const result = parseSummaryResponse(text);
    assert.equal(result.gist, '結論だけ');
  });

  test('前後に説明文や```が付いていてもJSON部分を抽出する', () => {
    const text = '```json\n{"gist":"要約","conclusion":"結論","action":"特になし","deadline":"記載なし"}\n```';
    const result = parseSummaryResponse(text);
    assert.equal(result.gist, '要約');
  });

  test('JSONとして解釈できない場合は本文ベースのフォールバックを返す', () => {
    const text = '要約できませんでした。これは長い説明文です。';
    const result = parseSummaryResponse(text);
    assert.equal(result.action, '特になし');
    assert.equal(result.deadline, '記載なし');
    assert.equal(result.gist, text.slice(0, 20));
  });
});

describe('generateWithRetry', () => {
  function fakeModel(failuresBeforeSuccess, status) {
    let calls = 0;
    return {
      calls: () => calls,
      generateContent: async () => {
        calls++;
        if (calls <= failuresBeforeSuccess) {
          const err = new Error('overloaded');
          err.status = status;
          throw err;
        }
        return { response: { text: () => 'ok' } };
      },
    };
  }

  test('503エラーはリトライ後に成功する', async () => {
    const model = fakeModel(2, 503);
    const noWait = async () => {};
    const result = await generateWithRetry(model, 'prompt', 3, noWait);
    assert.equal(result.response.text(), 'ok');
    assert.equal(model.calls(), 3);
  });

  test('429エラーもリトライ対象になる', async () => {
    const model = fakeModel(1, 429);
    const noWait = async () => {};
    const result = await generateWithRetry(model, 'prompt', 3, noWait);
    assert.equal(result.response.text(), 'ok');
  });

  test('リトライ対象外のエラーは即座に投げる', async () => {
    const model = {
      generateContent: async () => {
        const err = new Error('bad request');
        err.status = 400;
        throw err;
      },
    };
    await assert.rejects(() => generateWithRetry(model, 'prompt', 3, async () => {}), /bad request/);
  });

  test('リトライ回数を使い切ったら最後のエラーを投げる', async () => {
    const model = fakeModel(99, 503);
    await assert.rejects(() => generateWithRetry(model, 'prompt', 2, async () => {}), /overloaded/);
    assert.equal(model.calls(), 3); // attempt 0,1,2
  });
});
