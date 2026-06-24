const { google } = require('googleapis');
const { loadTokens, saveTokens, clearTokens } = require('./tokenStore');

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
      saveTokens(tokens);
      res.redirect('/');
    } catch (err) {
      console.error('OAuth callback error:', err);
      res.status(500).send('Authentication failed');
    }
  });

  app.post('/auth/logout', (req, res) => {
    clearTokens();
    res.json({ ok: true });
  });

  app.get('/auth/status', (req, res) => {
    res.json({ authenticated: !!loadTokens() });
  });
}

function requireAuth(req, res, next) {
  if (!loadTokens()) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  next();
}

function getAuthorizedClient() {
  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials(loadTokens());
  oauth2Client.on('tokens', (newTokens) => {
    saveTokens(newTokens);
  });
  return oauth2Client;
}

module.exports = { registerAuthRoutes, requireAuth, getAuthorizedClient };
