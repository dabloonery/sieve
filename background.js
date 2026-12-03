// Sieve service worker.
// MV3 service workers are ephemeral: this file keeps no state in globals and
// never runs LLM requests. Settings, the Highlight Tray and the Session Archive
// all live in chrome.storage.local; model traffic runs in sidepanel.js.
// "Saved quotes" in the UI are stored under the sieveTray key.

const TRAY_MENU_ID = 'add-to-sieve-tray';
const TRAY_COMMAND = 'add-to-sieve-tray';
const MAX_SNIPPET_CHARS = 5000;
const MAX_TRAY_ITEMS = 100;
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const OLLAMA_RULE_IDS = [1, 2, 3];

// Ollama refuses requests whose Origin is a chrome-extension:// address. These
// dynamic rules set Origin to a local address Ollama accepts, but only on
// requests Sieve itself makes (initiatorDomains is Sieve's own ID), so a
// website can never use them to reach Ollama. Rules 1 and 2 cover the default
// addresses; rule 3 follows a custom Ollama address set in Settings.
function ollamaRule(id, urlFilter) {
  return {
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Origin', operation: 'set', value: DEFAULT_OLLAMA_URL }]
    },
    condition: {
      urlFilter,
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest']
    }
  };
}

function customOllamaFilter(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    const filter = `|${u.protocol}//${u.host}/`;
    const defaults = ['|http://127.0.0.1:11434/', '|http://localhost:11434/'];
    return defaults.includes(filter) ? null : filter;
  } catch {
    return null;
  }
}

async function syncOllamaRules(ollamaUrl) {
  let url = ollamaUrl;
  if (url === undefined) {
    const { settings } = await chrome.storage.local.get('settings');
    url = settings && settings.ollamaUrl;
  }
  const rules = [
    ollamaRule(1, '|http://127.0.0.1:11434/'),
    ollamaRule(2, '|http://localhost:11434/')
  ];
  const custom = customOllamaFilter(url);
  if (custom) rules.push(ollamaRule(3, custom));
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: OLLAMA_RULE_IDS, addRules: rules });
  } catch (err) {
    console.warn('[Sieve] Could not set the Ollama rules:', err);
  }
}

function enablePanelOnActionClick() {
  return chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.warn('[Sieve] setPanelBehavior failed:', err));
}

function registerContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: TRAY_MENU_ID,
      title: 'Save quote to Sieve',
      contexts: ['selection']
    }, () => {
      if (chrome.runtime.lastError) {
        console.warn('[Sieve] Could not add the context menu:', chrome.runtime.lastError.message);
      }
    });
  });
}

async function updateTrayBadge(count) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#1A1917' });
    await chrome.action.setBadgeText({ text: count > 0 ? String(Math.min(count, 999)) : '' });
  } catch (err) {
    console.warn('[Sieve] Badge update failed:', err);
  }
}

function readSelectionInPage() {
  const sel = window.getSelection();
  return sel ? sel.toString() : '';
}

async function getSelectionFromTab(tabId, frameId) {
  const target = { tabId };
  if (typeof frameId === 'number') {
    if (frameId > 0) target.frameIds = [frameId];
  } else {
    target.allFrames = true; // keyboard shortcut: the selection may live in any frame
  }
  try {
    const results = await chrome.scripting.executeScript({ target, func: readSelectionInPage });
    for (const r of results || []) {
      if (r && typeof r.result === 'string' && r.result.trim()) return r.result;
    }
  } catch (err) {
    console.warn('[Sieve] Could not read selection:', err && err.message);
  }
  return '';
}

function cleanSnippet(text) {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return normalized.length > MAX_SNIPPET_CHARS
    ? normalized.slice(0, MAX_SNIPPET_CHARS).trim() + ' …'
    : normalized;
}

async function appendToTray(rawText, tab) {
  const text = cleanSnippet(rawText);
  if (!text) return;
  const { sieveTray } = await chrome.storage.local.get('sieveTray');
  const tray = Array.isArray(sieveTray) ? sieveTray : [];
  const last = tray[tray.length - 1];
  if (last && last.text === text && last.url === (tab && tab.url)) return; // ignore double-fires
  let id = Date.now();
  if (tray.some((item) => item.id === id)) id += 1;
  tray.push({
    id,
    text,
    title: (tab && tab.title) || 'Untitled page',
    url: (tab && tab.url) || '',
    timestamp: new Date().toISOString()
  });
  let trimmed = tray.slice(-MAX_TRAY_ITEMS);
  try {
    await chrome.storage.local.set({ sieveTray: trimmed });
  } catch (err) {
    // Storage is nearly full: drop the oldest closed sessions, keep the quote.
    if (!/quota/i.test(String(err && err.message))) throw err;
    const { closedSessions } = await chrome.storage.local.get('closedSessions');
    const sessions = Array.isArray(closedSessions) ? closedSessions : [];
    await chrome.storage.local.set({ closedSessions: sessions.slice(0, Math.floor(sessions.length / 2)) });
    trimmed = trimmed.slice(-Math.floor(MAX_TRAY_ITEMS / 2));
    await chrome.storage.local.set({ sieveTray: trimmed });
  }
  await updateTrayBadge(trimmed.length);
}

chrome.runtime.onInstalled.addListener(() => {
  onInstalled().catch((err) => console.warn('[Sieve] Install setup failed:', err));
});

async function onInstalled() {
  await enablePanelOnActionClick();
  registerContextMenu();
  await syncOllamaRules();
  const data = await chrome.storage.local.get(['isPro', 'sieveTray', 'closedSessions', 'firstVersion']);
  const defaults = {};
  if (typeof data.isPro !== 'boolean') defaults.isPro = false;
  // The version Sieve was first installed at, so a later release can treat
  // people who started on the all-free 1.0 differently. Never overwritten.
  if (typeof data.firstVersion !== 'string') defaults.firstVersion = chrome.runtime.getManifest().version;
  if (!Array.isArray(data.sieveTray)) defaults.sieveTray = [];
  if (!Array.isArray(data.closedSessions)) defaults.closedSessions = [];
  if (Object.keys(defaults).length) await chrome.storage.local.set(defaults);
  await updateTrayBadge(Array.isArray(data.sieveTray) ? data.sieveTray.length : 0);
}

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await enablePanelOnActionClick();
    await syncOllamaRules();
    const { sieveTray } = await chrome.storage.local.get('sieveTray');
    await updateTrayBadge(Array.isArray(sieveTray) ? sieveTray.length : 0);
  })().catch((err) => console.warn('[Sieve] Startup setup failed:', err));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = changes.settings.oldValue && changes.settings.oldValue.ollamaUrl;
  const after = changes.settings.newValue && changes.settings.newValue.ollamaUrl;
  if (before !== after) syncOllamaRules(after);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== TRAY_MENU_ID || !tab) return;
  (async () => {
    // Prefer the live selection (keeps line breaks); fall back to Chrome's copy.
    let text = '';
    if (typeof tab.id === 'number' && tab.id >= 0) {
      text = await getSelectionFromTab(tab.id, info.frameId);
    }
    if (!text) text = info.selectionText || '';
    await appendToTray(text, tab);
  })().catch((err) => console.warn('[Sieve] Could not save the quote:', err));
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== TRAY_COMMAND) return;
  (async () => {
    let target = tab;
    if (!target || typeof target.id !== 'number') {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      target = active;
    }
    if (!target || typeof target.id !== 'number' || !/^(https?|file):/i.test(target.url || '')) return;
    const text = await getSelectionFromTab(target.id);
    await appendToTray(text, target);
  })().catch((err) => console.warn('[Sieve] Could not save the quote:', err));
});
