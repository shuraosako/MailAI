const fs = require('fs');
const path = require('path');

const TOKEN_PATH = path.join(__dirname, '..', '.data', 'tokens.json');

function loadTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf-8'));
  } catch {
    return null;
  }
}

function saveTokens(tokens) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  const merged = { ...(loadTokens() || {}), ...tokens };
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(merged, null, 2));
}

function clearTokens() {
  fs.rmSync(TOKEN_PATH, { force: true });
}

module.exports = { loadTokens, saveTokens, clearTokens };
