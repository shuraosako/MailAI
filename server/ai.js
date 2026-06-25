const { GoogleGenerativeAI } = require('@google/generative-ai');

const MODEL = 'gemini-2.5-flash-lite';

const SIGNATURE = (process.env.MAIL_SIGNATURE || '').replace(/\\n/g, '\n');

function getModel(systemInstruction) {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  return genAI.getGenerativeModel({ model: MODEL, systemInstruction });
}

const RETRYABLE_STATUS_CODES = new Set([429, 503]);

// sleepFnはテストから実待機なしで注入できるようにするためのフック（本番では実際にsetTimeoutで待つ）
async function generateWithRetry(model, prompt, retries = 3, sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await model.generateContent(prompt);
    } catch (err) {
      const isRetryable = RETRYABLE_STATUS_CODES.has(err.status);
      if (!isRetryable || attempt === retries) throw err;
      // 429(レート制限)は503(過負荷)より長めに待つ。指数バックオフ + ジッターで再試行する
      const baseDelay = err.status === 429 ? 3000 : 1500;
      const delay = baseDelay * 2 ** attempt + Math.random() * 500;
      await sleepFn(delay);
    }
  }
}

// Geminiの応答テキストをパースする。JSON形式でない/壊れている場合は本文をそのまま要約として使うフォールバック
function parseSummaryResponse(text) {
  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : text);
    // ...parsedを先に展開しないと、parsed.gistが空文字列の場合にフォールバックが上書きされて消える
    return { ...parsed, gist: parsed.gist || parsed.conclusion };
  } catch (err) {
    return { gist: text.slice(0, 20), conclusion: text, action: '特になし', deadline: '記載なし' };
  }
}

async function summarizeEmail({ subject, from, body }) {
  const model = getModel(
    '与えられたメールを日本語で要約するアシスタントです。出力は必ず次のJSON形式のみで返してください（説明文や```は不要）: ' +
      '{"gist": "一覧でひと目で内容がわかる超短文要約（15〜20文字程度、句点なし）", ' +
      '"conclusion": "結論の要約（1〜2文）", ' +
      '"action": "受信者が実際に行うべき対応（返信・申込・支払いなど）。なければ必ず\\"特になし\\"", ' +
      '"deadline": "期日（なければ\\"記載なし\\"）"}\n' +
      '"action"は厳しめに判定してください。セキュリティ通知、ログイン通知、広告・キャンペーン案内、ニュースレター、求人紹介、自動送信の通知メールなどは、' +
      '受信者が今すぐ何かする必要がない限り"特になし"としてください。送信者から明確に返信・確認・申込・支払いなどを求められている場合のみactionを記載してください。'
  );
  const result = await generateWithRetry(model, `件名: ${subject}\n送信者: ${from}\n本文:\n${body}`);
  return parseSummaryResponse(result.response.text());
}

async function generateReply({ points, originalEmail }) {
  const model = getModel(
    'あなたは日本語のビジネスメール作成アシスタントです。ユーザーが入力した要点を基に、丁寧な返信メール本文を作成してください。' +
      '宛先の挨拶から始め、要点を自然な文章にまとめ、結びの挨拶で終えてください。署名は含めないでください（システムが別途付加します）。' +
      '出力はメール本文のテキストのみとし、件名や前置きの説明は含めないでください。'
  );
  const result = await generateWithRetry(model, 
    `元のメール（件名: ${originalEmail.subject}、送信者: ${originalEmail.from}）:\n${originalEmail.body}\n\n返信で伝えたい要点:\n${points}`
  );
  const text = result.response.text();
  return `${text.trim()}\n\n${SIGNATURE}`;
}

async function composeEmail({ points }) {
  const model = getModel(
    'あなたは日本語のビジネスメール作成アシスタントです。ユーザーが入力した要点を基に、新しいメール本文を一から作成してください。' +
      '宛先への挨拶から始め、要点を自然な文章にまとめ、結びの挨拶で終えてください。署名は含めないでください（システムが別途付加します）。' +
      '出力はメール本文のテキストのみとし、件名や前置きの説明は含めないでください。'
  );
  const result = await generateWithRetry(model, `メールで伝えたい要点:\n${points}`);
  const text = result.response.text();
  return `${text.trim()}\n\n${SIGNATURE}`;
}

module.exports = { summarizeEmail, generateReply, composeEmail, SIGNATURE, generateWithRetry, parseSummaryResponse };
