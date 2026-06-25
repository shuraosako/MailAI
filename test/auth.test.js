const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { isReauthError } = require('../server/auth');

describe('isReauthError', () => {
  test('401コードのエラーを再認証エラーと判定する', () => {
    assert.equal(isReauthError({ code: 401 }), true);
  });

  test('レスポンスステータス401も再認証エラーと判定する', () => {
    assert.equal(isReauthError({ response: { status: 401 } }), true);
  });

  test('invalid_grantエラーを再認証エラーと判定する', () => {
    assert.equal(isReauthError({ response: { data: { error: 'invalid_grant' } } }), true);
  });

  test('通常の500エラーは再認証エラーではない', () => {
    assert.equal(isReauthError({ code: 500 }), false);
  });

  test('エラー情報がない場合はfalseを返す', () => {
    assert.equal(isReauthError({}), false);
  });
});
