const { google } = require('googleapis');
const { loadTokensForUser, saveTokensForUser, clearTokensForUser } = require('./tokenStore');
const logger = require('./logger');

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/userinfo.email',
];

function createOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

async function fetchUserEmail(oauth2Client) {
  const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
  const { data } = await oauth2.userinfo.get();
  return data.email;
}

function registerAuthRoutes(app) {
  app.get('/auth/login', (req, res) => {
    const oauth2Client = createOAuthClient();
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES,
    });
    res.redirect(url);
  });

  app.get('/callback', async (req, res) => {
    const { code } = req.query;
    if (!code) {
      return res.status(400).send('Missing authorization code');
    }
    try {
      const oauth2Client = createOAuthClient();
      const { tokens } = await oauth2Client.getToken(code);
      oauth2Client.setCredentials(tokens);
      const email = await fetchUserEmail(oauth2Client);

      saveTokensForUser(email, tokens);
      req.session.accounts = Array.from(new Set([...(req.session.accounts || []), email]));
      req.session.activeEmail = email;

      res.redirect('/');
    } catch (err) {
      logger.error('OAuth callback error', { error: err.message, stack: err.stack });
      res.status(500).send('Authentication failed');
    }
  });

  // アクティブなアカウントのみログアウトする（トークンも破棄）。他のアカウントはセッションに残る
  app.post('/auth/logout', (req, res) => {
    const email = req.session.activeEmail;
    if (email) {
      clearTokensForUser(email);
      req.session.accounts = (req.session.accounts || []).filter((e) => e !== email);
      req.session.activeEmail = req.session.accounts[0] || null;
    }
    res.json({ ok: true });
  });

  app.post('/auth/switch', (req, res) => {
    const { email } = req.body;
    if (!email || !(req.session.accounts || []).includes(email)) {
      return res.status(400).json({ error: '不明なアカウントです' });
    }
    req.session.activeEmail = email;
    res.json({ ok: true });
  });

  app.get('/auth/status', (req, res) => {
    const accounts = req.session.accounts || [];
    const activeEmail = req.session.activeEmail;
    res.json({
      authenticated: !!(activeEmail && loadTokensForUser(activeEmail)),
      email: activeEmail || null,
      accounts,
    });
  });
}

function requireAuth(req, res, next) {
  const email = req.session.activeEmail;
  if (!email || !loadTokensForUser(email)) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  next();
}

function getAuthorizedClient(req) {
  const email = req.session.activeEmail;
  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials(loadTokensForUser(email));
  oauth2Client.on('tokens', (newTokens) => {
    saveTokensForUser(email, newTokens);
  });
  return oauth2Client;
}

// リフレッシュトークン失効などGoogle側の再認証要求エラーを判定する
function isReauthError(err) {
  const code = err && (err.code || err.status || (err.response && err.response.status));
  const reason = (err && err.response && err.response.data && err.response.data.error) || '';
  return Number(code) === 401 || reason === 'invalid_grant';
}

// API呼び出し失敗時の共通処理: 再認証が必要ならセッションを失効させて401を返し、それ以外は500を返す
function handleApiError(req, res, err, fallbackMessage) {
  if (isReauthError(err)) {
    const email = req.session.activeEmail;
    if (email) {
      clearTokensForUser(email);
      req.session.accounts = (req.session.accounts || []).filter((e) => e !== email);
      req.session.activeEmail = req.session.accounts[0] || null;
    }
    return res.status(401).json({ error: '再ログインが必要です', code: 'REAUTH_REQUIRED' });
  }
  logger.error('api_error', {
    path: req.path,
    method: req.method,
    error: err.message,
    stack: err.stack,
    email: (req.session && req.session.activeEmail) || null,
  });
  return res.status(500).json({ error: fallbackMessage });
}

module.exports = { registerAuthRoutes, requireAuth, getAuthorizedClient, handleApiError, isReauthError };
