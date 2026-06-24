const fs = require('fs');
const path = require('path');

const TOKEN_PATH = path.join(__dirname, '..', '.data', 'tokens.json');

// tokens.json: { "user@example.com": { access_token, refresh_token, ... }, ... }
function loadAllTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

function saveAllTokens(all) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(all, null, 2));
}

function loadTokensForUser(email) {
  if (!email) return null;
  const all = loadAllTokens();
  return all[email] || null;
}

function saveTokensForUser(email, tokens) {
  const all = loadAllTokens();
  all[email] = { ...(all[email] || {}), ...tokens };
  saveAllTokens(all);
}

function clearTokensForUser(email) {
  const all = loadAllTokens();
  delete all[email];
  saveAllTokens(all);
}

module.exports = {
  loadTokensForUser,
  saveTokensForUser,
  clearTokensForUser,
};
