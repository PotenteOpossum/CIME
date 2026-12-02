import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { readSecureFile, writeSecureFile, isEncryptedFile } from '../security/secureFiles.js';
import { encryptionEnabled } from '../security/keyring.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Tests can redirect logs alongside their isolated database so an audit run
// never changes the real decision history.
const logsDir = process.env.CIME_LOG_DIR || path.join(__dirname, '../../logs');
const logPath = path.join(logsDir, 'current_decision_log.json');

// The log records agent decisions about participant content, so it is encrypted at rest
// with this run's data key (secureFiles). A log left in plain text by an older version is
// re-encrypted the first time it is read in encrypted mode.
function loadLog() {
  if (!fs.existsSync(logPath)) return null;
  const bytes = fs.readFileSync(logPath);
  if (!isEncryptedFile(bytes) && encryptionEnabled()) {
    const text = bytes.toString('utf-8');
    writeSecureFile(logPath, text);
    return JSON.parse(text);
  }
  return JSON.parse(readSecureFile(logPath).toString('utf-8'));
}

function saveLog(logData) {
  writeSecureFile(logPath, JSON.stringify(logData, null, 2));
}

export function initializeLog(settings, globalQuestion, decisionContext) {
  saveLog({
    started_at: new Date().toISOString(),
    global_question: globalQuestion,
    decision_context: decisionContext,
    initial_settings: settings,
    setting_updates: [],
    agent_events: []
  });
}

function append(listName, entry, label) {
  try {
    const logData = loadLog();
    if (!logData) return;
    logData[listName].push(entry);
    saveLog(logData);
  } catch (e) {
    console.error(`Failed to append ${label} to decision log:`, e.message);
  }
}

export function appendSettingUpdate(settings) {
  append('setting_updates', { updated_at: new Date().toISOString(), settings }, 'setting update');
}

export function appendAgentEvent(agentKey, summary, detail) {
  append('agent_events', { created_at: new Date().toISOString(), agent: agentKey, summary, detail }, 'agent event');
}

export function readLog() {
  try {
    return loadLog();
  } catch (e) {
    console.error('Failed to read decision log:', e.message);
    return null;
  }
}
