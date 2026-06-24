const { GoogleGenerativeAI } = require('@google/generative-ai');

const MODEL = 'gemini-2.5-flash';

const SIGNATURE = (process.env.MAIL_SIGNATURE || '').replace(/\\n/g, '\n');

function getModel(systemInstruction) {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  return genAI.getGenerativeModel({ model: MODEL, systemInstruction });
}

async function summarizeEmail({ subject, from, body }) {
  const model = getModel(
    '与えられたメールを日本語で要約するアシスタントです。出力は必ず次のJSON形式のみで返してください（説明文や```は不要）: ' +
      '{"conclusion": "結論の要約", "action": "要対応事項（なければ\\"特になし\\"）", "deadline": "期日（なければ\\"記載なし\\"）"}'
  );
  const result = await model.generateContent(`件名: ${subject}\n送信者: ${from}\n本文:\n${body}`);
  const text = result.response.text();

  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    return JSON.parse(jsonMatch ? jsonMatch[0] : text);
  } catch (err) {
    return { conclusion: text, action: '特になし', deadline: '記載なし' };
  }
}

async function generateReply({ points, originalEmail }) {
  const model = getModel(
    'あなたは日本語のビジネスメール作成アシスタントです。ユーザーが入力した要点を基に、丁寧な返信メール本文を作成してください。' +
      '宛先の挨拶から始め、要点を自然な文章にまとめ、結びの挨拶で終えてください。署名は含めないでください（システムが別途付加します）。' +
      '出力はメール本文のテキストのみとし、件名や前置きの説明は含めないでください。'
  );
  const result = await model.generateContent(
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
  const result = await model.generateContent(`メールで伝えたい要点:\n${points}`);
  const text = result.response.text();
  return `${text.trim()}\n\n${SIGNATURE}`;
}

module.exports = { summarizeEmail, generateReply, composeEmail, SIGNATURE };
