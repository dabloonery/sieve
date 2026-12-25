// Sieve side panel: multi-tab research synthesizer and session closer.
// All LLM fetch() streams run here (never in the service worker), and all
// settings and state persist in chrome.storage.local.

import { ZOTERO_PERMISSION, sendToZotero, downloadRis } from './zotero.js';

/* =========================================================================
   Constants
   ========================================================================= */

const DEFAULT_SETTINGS = {
  provider: 'ollama',
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3:4b-instruct-2507',
  ollamaNumCtx: 16384,
  openaiBaseUrl: 'http://127.0.0.1:8080/v1', // llama.cpp's llama-server
  openaiApiKey: '',
  openaiModel: '',
  temperature: 0.3,
  theme: 'auto',
  obsidian: false,   // shows the Obsidian button and makes Copy give plain Markdown
  obsidianVault: '',
  obsidianFolder: '',
  closeExport: 'copy',
  showPinned: false,
  outputMode: 'synthesis',
  paperLookup: false, // opt-in: sends paper IDs (never pages) to Semantic Scholar / OpenAlex
  zotero: false,      // shows the Zotero button
  archive: false,     // shows the ARCHIVE button (sends page addresses to archive.org)
  noAi: false         // picked "No AI for now" at the start and hasn't picked an AI since
};

const LIMITS = {
  singleTabChars: 12000, // one tab: full read
  mapTabChars: 6000,     // multi-tab pass 1: per-tab read
  mapWords: 220,         // multi-tab pass 1: per-tab note length
  legacyBuiltinChars: 7000,
  maxArchive: 25,        // closed sessions kept
  maxTray: 100,          // saved quotes kept
  storageSoftLimit: 8 * 1024 * 1024, // prune before Chrome's 10 MB local quota
  wakeTimeoutMs: 15000,  // how long to wait for a sleeping tab to load
  scriptTimeoutMs: 8000, // how long one page read may take
  customChars: 1500,     // custom instructions, per format
  metaTimeoutMs: 3000    // Links & Quotes Only: how long one page-details read may take
};

// Longest answer Sieve accepts, in characters. A small model sometimes
// repeats itself without end; past this length Sieve stops it and keeps the
// text so far. Normal answers are far shorter (a note ~1,500, a result ~9,000).
const OUTPUT_LIMITS = { map: 4000, final: 16000 };

// Watches an answer as it streams in. Returns 'long' past maxChars, 'loop'
// once the same full line (25+ characters) has come 3 times, else ''.
// A looping model on a slow computer would take half an hour to reach the
// length limit, so repeats are caught on their own.
function makeRunawayGuard(maxChars) {
  let total = 0;
  let partial = '';
  const counts = new Map();
  return (delta) => {
    total += delta.length;
    if (total >= maxChars) return 'long';
    partial += delta;
    const lines = partial.split('\n');
    partial = lines.pop();
    for (const raw of lines) {
      const line = raw.trim().replace(/\s+/g, ' ');
      if (line.length < 25 || /^[|:\-\s]+$/.test(line)) continue;
      const n = (counts.get(line) || 0) + 1;
      counts.set(line, n);
      if (n >= 3) return 'loop';
    }
    return '';
  };
}

// Drops repeated copies of the same long line (keeps the first).
function dedupeLines(md) {
  const seen = new Set();
  return String(md || '').split('\n').filter((raw) => {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line.length < 25 || /^[|:\-\s]+$/.test(line)) return true;
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  }).join('\n');
}

// Every format works on any number of tabs. Links & Quotes Only needs no AI.
const MODES = {
  synthesis: { label: 'Compare', ai: true },
  actions: { label: 'Action & Deadline Checklist', ai: true },
  claims: { label: 'Claims & Citations Table', ai: true },
  dump: { label: 'Links & Quotes Only', ai: false }
};

// Appended to every LLM prompt so output reads like notes, not a chat reply.
// It must not ask for [Title](URL) links: the per-tab pass has no tags to cite,
// and small models copied that example literally into their notes.
const NO_FLUFF_RULE = "Start immediately with the first Markdown heading, table, or bullet point. Do NOT include conversational intros ('Here is a summary', 'Sure!') or sign-offs. Be concise and copy numbers and dates exactly. When the material gives source tags like [S1], cite with those tags. Never write URLs or Markdown links yourself.";

// When the saved Ollama model is not installed, pick the first of these that
// is (the models tested with the eval kit, best first), else the first one.
// One-click addresses for common OpenAI-compatible servers (Settings).
const SERVER_PRESETS = {
  llamacpp: { name: 'llama.cpp', url: 'http://127.0.0.1:8080/v1' },
  lmstudio: { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1' },
  vllm: { name: 'vLLM', url: 'http://127.0.0.1:8000/v1' },
  openrouter: { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1' }
};

const PREFERRED_OLLAMA_MODELS = ['qwen3:4b-instruct-2507', 'qwen3:8b', 'llama3.2:3b', 'qwen2.5:3b'];

/* =========================================================================
   State (panel memory only; everything durable goes to chrome.storage.local)
   ========================================================================= */

const state = {
  settings: { ...DEFAULT_SETTINGS },
  windowId: null,
  tabs: [],
  checked: new Set(),
  userTouchedSelection: false,
  lastTickedId: null, // the last tab row clicked, for shift-click ranges
  resultClosed: false, // the note on screen belongs to tabs that are now closed
  closeAfterRun: false, // the running note was started by SAVE NOTE & CLOSE
  tray: [],
  sessions: [],
  running: false,
  controller: null,
  result: { markdown: '', meta: null },
  error: '',
  notice: null,
  connection: 'checking',
  runStep: 0,
  runTotal: 0,
  notes: [],
  openArchiveIds: new Set(),
  otherWsCount: 0,
  currentWs: '',
  tabGroups: new Map(),     // groupId -> { title, color, collapsed }
  groupMembers: new Map(),  // fold key -> tabs under that header, rebuilt by renderTabs
  folds: new Map(),         // fold key -> true when the user folded it (this panel only)
  listFolded: false,        // the whole tab list is folded to a summary (storage key tabListFolded)
  asleepAtRun: null,        // ids of tabs that were asleep when the run started
  tabStatus: new Map(),     // tabId -> { kind: 'waking' | 'limited', reason }
  grantedOrigins: [],       // optional host permissions currently granted
  customPrompts: {},        // per-format extra instructions (storage key customInstructions)
  pendingRetry: null,
  errorAction: null,        // 'settings' when the AI provider failed
  lastClosed: null,         // id of the session just saved, for the undo notice
  tipShown: false           // the one-time "tick more tabs" tip
};

const $ = (id) => document.getElementById(id);
const els = {};

/* =========================================================================
   Small utilities
   ========================================================================= */

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function todayISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Shorter form for lists: drops the year when it is this year.
function formatShortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const opts = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleString(undefined, opts);
}

function domainOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return 'local file';
    return u.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function slugify(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

function slugFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    return slugify(parts[parts.length - 1] || u.hostname);
  } catch {
    return '';
  }
}

function yamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

function clipText(text, ratio) {
  if (ratio >= 1) return text;
  const n = Math.max(200, Math.floor(text.length * ratio));
  return text.length > n ? text.slice(0, n).trimEnd() + ' …' : text;
}

function wordCount(text) {
  const m = String(text || '').trim().match(/\S+/g);
  return m ? m.length : 0;
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function isListableUrl(url) {
  return /^(https?|file):/i.test(url || '');
}

function isScriptableUrl(url) {
  if (!isListableUrl(url)) return false;
  return !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}

function plural(n, word) {
  const suffix = word === word.toUpperCase() ? 'S' : 's';
  return `${n} ${word}${n === 1 ? '' : suffix}`;
}

// Inline confirmation instead of popups: "COPY MARKDOWN" -> "COPIED ✓" for 1.5s.
function flashButton(btn, text, ok = true, ms = 1500) {
  if (!btn) return;
  if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
  clearTimeout(Number(btn.dataset.flashTimer || 0));
  btn.textContent = text;
  btn.classList.toggle('is-confirmed', ok);
  const timer = setTimeout(() => {
    if (btn.dataset.originalHtml) btn.innerHTML = btn.dataset.originalHtml;
    delete btn.dataset.originalHtml;
    btn.classList.remove('is-confirmed');
    // Restoring the button's HTML made a new label element.
    if (btn === els.closeTabsBtn) { els.closeTabsLabel = $('closeTabsLabel'); updateTabCounts(); }
  }, ms);
  btn.dataset.flashTimer = String(timer);
}

function isAbortError(err) {
  return err && (err.name === 'AbortError' || (state.controller && state.controller.signal.aborted));
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw new DOMException('Stopped by user.', 'AbortError');
}

function tabUrl(tab) {
  return tab.url || tab.pendingUrl || '';
}

/* =========================================================================
   Storage
   ========================================================================= */

async function loadState() {
  const data = await chrome.storage.local.get(['settings', 'lastResult', 'sieveTray', 'closedSessions', 'customInstructions', 'customPrompts', 'multiTabTipShown', 'howItWorksDone', 'tabListFolded', 'moreOptionsOpen']);
  state.listFolded = data.tabListFolded === true;
  state.moreOpen = data.moreOptionsOpen === true;
  state.howItWorksDone = data.howItWorksDone === true;
  state.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
  // Builds before 1.0.0 always showed the Obsidian button. Keep it for anyone
  // who had set it up.
  if (data.settings && data.settings.obsidian === undefined && (data.settings.closeExport === 'obsidian' || String(data.settings.obsidianVault || '').trim())) {
    state.settings.obsidian = true;
  }
  if (!state.settings.obsidian && state.settings.closeExport === 'obsidian') state.settings.closeExport = 'copy';
  if (!MODES[state.settings.outputMode]) state.settings.outputMode = 'synthesis';
  state.customPrompts = data.customInstructions && typeof data.customInstructions === 'object' ? data.customInstructions : {};
  // 1.5.0 stored full replacement prompts, which dropped the multi-tab sections.
  // Custom instructions are now added on top of the format, so the old copies go.
  if (data.customPrompts !== undefined) await chrome.storage.local.remove('customPrompts');
  state.tipShown = data.multiTabTipShown === true;
  state.tray = Array.isArray(data.sieveTray) ? data.sieveTray : [];
  state.sessions = Array.isArray(data.closedSessions) ? data.closedSessions : [];
  if (data.lastResult && typeof data.lastResult.markdown === 'string') {
    state.result = {
      markdown: data.lastResult.markdown,
      meta: data.lastResult.meta || null,
      refs: data.lastResult.refs || null,
      tabUrls: Array.isArray(data.lastResult.tabUrls) ? data.lastResult.tabUrls : [],
      items: Array.isArray(data.lastResult.items) ? data.lastResult.items : [],
      archived: data.lastResult.archived && typeof data.lastResult.archived === 'object' ? data.lastResult.archived : {}
    };
  }
}

async function saveSettings(patch) {
  Object.assign(state.settings, patch);
  await chrome.storage.local.set({ settings: state.settings });
  updateProviderLine();
}

// chrome.storage.local holds 10 MB. Before a write would get close to that,
// drop the oldest closed sessions (then the last result) to make room.
async function pruneStorage() {
  let used = 0;
  try { used = await chrome.storage.local.getBytesInUse(null); } catch { return; }
  if (used < LIMITS.storageSoftLimit) return;
  const { closedSessions } = await chrome.storage.local.get('closedSessions');
  let sessions = Array.isArray(closedSessions) ? closedSessions.slice(0, LIMITS.maxArchive) : [];
  while (sessions.length && used >= LIMITS.storageSoftLimit) {
    sessions = sessions.slice(0, Math.max(0, Math.floor(sessions.length * 0.6)));
    await chrome.storage.local.set({ closedSessions: sessions });
    used = await chrome.storage.local.getBytesInUse(null);
  }
  if (used >= LIMITS.storageSoftLimit) await chrome.storage.local.remove('lastResult');
}

async function storageSet(items) {
  try {
    await chrome.storage.local.set(items);
  } catch (err) {
    if (!/quota/i.test(String(err && err.message))) throw err;
    await pruneStorage();
    await chrome.storage.local.set(items);
  }
  pruneStorage().catch(() => {});
}

async function persistResult() {
  if (!state.result.markdown.trim()) return;
  await storageSet({
    lastResult: {
      markdown: state.result.markdown,
      meta: state.result.meta,
      refs: state.result.refs || null,
      tabUrls: state.result.tabUrls || [],
      items: state.result.items || [],
      archived: state.result.archived || {},
      savedAt: new Date().toISOString()
    }
  });
}

async function saveTray(tray) {
  state.tray = tray.slice(-LIMITS.maxTray);
  await storageSet({ sieveTray: state.tray });
  try {
    await chrome.action.setBadgeText({ text: tray.length ? String(Math.min(tray.length, 999)) : '' });
  } catch (err) {
    console.warn('[Sieve] Badge update failed:', err);
  }
}

/* =========================================================================
   Theme, provider line, tier
   ========================================================================= */

function applyTheme() {
  const t = state.settings.theme;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

function providerLabel() {
  const s = state.settings;
  if (s.provider === 'ollama') return `Ollama (${s.ollamaModel || 'no model chosen'})`;
  if (s.provider === 'builtin') return "Chrome's built-in AI";
  const preset = serverPresetFor(s.openaiBaseUrl);
  return `${preset ? preset.name : (domainOf(s.openaiBaseUrl) || 'your server')} (${s.openaiModel || 'no model chosen'})`;
}

// Calm connection pill: OLLAMA // READY, CHROME AI // READY, LOCAL OFFLINE ...
function renderConnection() {
  // The main button depends on whether any AI is reachable.
  queueMicrotask(() => updateRunControls());
  const s = state.settings;
  const c = state.connection;
  let text;
  let kind;
  if (c === 'checking') {
    text = 'Checking';
    kind = 'checking';
  } else if (s.provider === 'ollama') {
    text = c === 'ready' ? 'Ollama ready' : (c === 'no-models' ? 'Ollama: no models' : 'Ollama off');
    kind = c === 'ready' ? 'ok' : 'off';
  } else if (s.provider === 'builtin') {
    text = { ready: 'Chrome AI ready', downloadable: 'Chrome AI not downloaded', downloading: 'Chrome AI downloading' }[c] || 'Chrome AI unavailable';
    kind = c === 'ready' ? 'ok' : 'off';
  } else {
    const preset = serverPresetFor(s.openaiBaseUrl);
    const name = preset ? preset.name : 'Server';
    text = c === 'ready' ? `${name} ready` : (c === 'error' ? `${name} not answering` : `${name} not set up`);
    kind = c === 'ready' ? 'ok' : 'off';
  }
  if (s.outputMode === 'dump' && kind !== 'ok' && c !== 'checking') {
    text = 'No AI needed';
    kind = '';
  } else if (s.noAi && kind !== 'ok' && c !== 'checking') {
    // Someone who chose "No AI for now" never set up Ollama: don't name it.
    text = 'No AI set up';
    kind = '';
  }
  els.connPill.className = `conn-pill ${kind}`;
  els.connText.textContent = text;
  els.connPill.title = `${providerLabel()}. Click to change the AI provider.`;
}

function updateProviderLine() {
  renderConnection();
}

async function checkConnection() {
  const s = state.settings;
  if (s.provider === 'ollama') {
    await refreshOllamaModels({ silent: true });
  } else if (s.provider === 'builtin') {
    const avail = await builtinAvailability();
    state.connection = avail === 'available' ? 'ready' : avail;
  } else {
    await refreshServerModels({ silent: true });
  }
  renderConnection();
}

function renderPromptEditor() {
  const mode = els.promptMode.value || 'synthesis';
  const custom = typeof state.customPrompts[mode] === 'string' ? state.customPrompts[mode].trim() : '';
  els.promptText.value = custom;
  els.promptState.textContent = custom ? 'In use' : 'None saved';
  els.promptReset.disabled = !custom;
}

async function savePrompt() {
  const mode = els.promptMode.value;
  const text = els.promptText.value.trim();
  const next = { ...state.customPrompts };
  if (!text) delete next[mode];
  else next[mode] = text.slice(0, LIMITS.customChars);
  state.customPrompts = next;
  await storageSet({ customInstructions: next });
  renderPromptEditor();
  flashButton(els.promptSave, 'Saved');
}

async function resetPrompt() {
  const next = { ...state.customPrompts };
  delete next[els.promptMode.value];
  state.customPrompts = next;
  await storageSet({ customInstructions: next });
  renderPromptEditor();
  flashButton(els.promptReset, 'Cleared');
}

/* =========================================================================
   Status + toast
   ========================================================================= */

function setStatus(text, kind = '') {
  // "Ready" with nothing going on says nothing the top bar doesn't, so hide it.
  els.statusBlock.classList.toggle('is-idle', !kind && (!text || text === 'Ready'));
  els.statusText.textContent = text;
  els.statusText.title = text;
  els.statusDot.className = `status-dot ${kind}`;
  // The status line is hidden from screen readers while a drawer makes the
  // panel inert, so repeat finished or failed messages in the toast.
  if (els.app && els.app.inert && els.welcome.hidden && kind !== 'busy' && text) toast(text);
}

function setProgress(fraction) {
  if (fraction == null) {
    els.progress.hidden = true;
    els.progressFill.style.width = '0';
    return;
  }
  els.progress.hidden = false;
  els.progressFill.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}

let toastTimer = null;
function toast(message, ms = 2600) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

/* =========================================================================
   Section A: live tab list
   ========================================================================= */

function checkedTabs() {
  return state.tabs.filter((t) => state.checked.has(t.id));
}

// Vivaldi keeps every workspace's tabs in one window and tags each tab with
// its workspace in vivExtData. Other browsers have no such field ('' for all).
function workspaceOf(tab) {
  if (!tab || !tab.vivExtData) return '';
  try {
    const d = typeof tab.vivExtData === 'string' ? JSON.parse(tab.vivExtData) : tab.vivExtData;
    if (!d || typeof d !== 'object') return '';
    const id = d.workspaceId ?? d.workspace_id ?? d.workspace;
    return id != null && id !== '' ? String(id) : '';
  } catch {
    return '';
  }
}

async function loadTabGroups() {
  state.tabGroups = new Map();
  if (!chrome.tabGroups || !chrome.tabGroups.query) return;
  try {
    const groups = await chrome.tabGroups.query({ windowId: state.windowId });
    for (const g of groups) state.tabGroups.set(g.id, { title: g.title || '', color: g.color || 'grey', collapsed: g.collapsed === true });
  } catch (err) {
    console.warn('[Sieve] Could not read tab groups:', err);
  }
}

async function refreshTabs({ initial = false } = {}) {
  if (state.windowId == null) return;
  const [all] = await Promise.all([chrome.tabs.query({ windowId: state.windowId }), loadTabGroups()]);
  let visible = all
    .filter((t) => isListableUrl(tabUrl(t)))
    .filter((t) => state.settings.showPinned || !t.pinned)
    .sort((a, b) => a.index - b.index);
  // Vivaldi workspaces: list the current workspace, and the others only on request.
  const activeTab = all.find((t) => t.active);
  state.currentWs = workspaceOf(activeTab);
  const usesWorkspaces = all.some((t) => workspaceOf(t));
  const others = usesWorkspaces ? visible.filter((t) => workspaceOf(t) !== state.currentWs) : [];
  state.otherWsCount = others.length;
  // Other workspaces come after this one, each folded under its own header.
  if (others.length) {
    const here = visible.filter((t) => workspaceOf(t) === state.currentWs);
    visible = [...here, ...others];
  }
  const ids = new Set(visible.map((t) => t.id));
  for (const id of [...state.checked]) if (!ids.has(id)) state.checked.delete(id);
  if ((initial || !state.userTouchedSelection) && state.checked.size === 0) {
    const active = visible.find((t) => t.active);
    if (active) state.checked.add(active.id);
  }
  state.tabs = visible;
  renderTabs();
}

const scheduleTabsRefresh = debounce(() => {
  refreshTabs().catch((err) => console.warn('[Sieve] Tab refresh failed:', err));
}, 150);

const GROUP_COLORS = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);

// Header row for a section, a tab group or another workspace: one checkbox for
// all of its tabs, and a button that folds them away. key is "sec:awake",
// "sec:asleep", "ws:<id>" or "<ws>|g:<groupId>".
function makeGroupHeader(key, label, count, { color = '', kind = 'group', folded = false } = {}) {
  const li = document.createElement('li');
  li.className = `tab-group tab-group-${kind}` + (folded ? ' is-folded' : '');
  const row = document.createElement('div');
  row.className = 'tab-group-row';
  row.dataset.groupKey = key;
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.dataset.groupKey = key;
  cb.setAttribute('aria-label', `Include all ${count} tabs in ${label}`);
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'fold-btn';
  fold.dataset.foldKey = key;
  fold.setAttribute('aria-expanded', String(!folded));
  const sw = document.createElement('span');
  sw.className = 'group-swatch' + (kind === 'section' ? ' swatch-none' : '') + (color && GROUP_COLORS.has(color) ? ` swatch-${color}` : '');
  sw.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'group-name';
  name.textContent = label;
  const n = document.createElement('span');
  n.className = 'group-count';
  n.dataset.countKey = key;
  n.textContent = String(count);
  const mark = document.createElement('span');
  mark.className = 'fold-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = folded ? '+' : '-';
  fold.append(sw, name, n, mark);
  row.append(cb, fold);
  const box = document.createElement('ul');
  box.className = 'group-tabs';
  box.hidden = folded;
  li.append(row, box);
  return { li, box };
}

function groupKeyOf(tab) {
  const ws = workspaceOf(tab);
  return tab.groupId != null && tab.groupId !== -1 ? `${ws}|g:${tab.groupId}` : '';
}

function tabsInGroupKey(key) {
  return state.groupMembers.get(key) || [];
}

// While a run wakes tabs, they keep the place they had when it started, so
// rows don't jump between Awake and Asleep under the cursor.
function isAsleep(tab) {
  if (state.running && state.asleepAtRun) return state.asleepAtRun.has(tab.id);
  return Boolean(tab.discarded);
}

// What SELECT ALL acts on: the tabs that match the search, or else every tab
// in this workspace (other Vivaldi workspaces are ticked from their header).
function selectScope() {
  const q = findQuery();
  return q ? state.tabs.filter((t) => tabMatches(t, q)) : state.tabs.filter((t) => workspaceOf(t) === state.currentWs);
}

function findQuery() {
  return els.tabFind ? els.tabFind.value.trim().toLowerCase() : '';
}

function tabMatches(tab, q) {
  if (!q) return true;
  return `${tab.title || ''} ${tabUrl(tab)}`.toLowerCase().includes(q);
}

function isFolded(key, fallback) {
  return state.folds.has(key) ? state.folds.get(key) : fallback;
}

function makeTabItem(tab, { asleepFlag = true } = {}) {
  const url = tabUrl(tab);
  const li = document.createElement('li');
  const row = document.createElement('div');
  const isChecked = state.checked.has(tab.id);
  const asleep = isAsleep(tab);
  row.className = 'tab-row' + (isChecked ? ' is-checked' : '') + (asleep ? ' is-asleep' : ' is-awake') + (tab.active ? ' is-active' : '');
  row.dataset.tabId = String(tab.id);
  row.title = `${tab.title || url}\n${url}`;

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = isChecked;
  cb.dataset.tabId = String(tab.id);
  cb.setAttribute('aria-label', `Include ${tab.title || url}${asleep ? ' (asleep)' : ''}`);

  const fav = document.createElement('span');
  fav.className = 'favicon';
  const blank = () => { fav.textContent = ''; const b = document.createElement('span'); b.className = 'favicon-letter'; b.setAttribute('aria-hidden', 'true'); b.textContent = (domainOf(url).replace(/^www\./, '')[0] || '').replace(/[^a-z]/i, ''); fav.appendChild(b); };
  if (tab.favIconUrl && /^(https?:|data:image\/)/i.test(tab.favIconUrl)) {
    const img = document.createElement('img');
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = tab.favIconUrl;
    img.addEventListener('error', blank, { once: true });
    fav.appendChild(img);
  } else {
    blank();
  }

  const text = document.createElement('span');
  text.className = 'tab-text';
  const title = document.createElement('span');
  title.className = 'tab-title';
  title.textContent = tab.title || url;
  const dom = document.createElement('span');
  dom.className = 'tab-domain';
  dom.textContent = domainOf(url);
  text.append(title, dom);

  const end = document.createElement('span');
  end.className = 'tab-end';
  const status = state.tabStatus.get(tab.id);
  if (tab.active) end.appendChild(makeFlag('Viewing', 'flag-here', 'The tab you are looking at now.'));
  if (status && status.kind === 'waking') end.appendChild(makeFlag('Waking', 'flag-busy'));
  else if (status && status.kind === 'limited') end.appendChild(makeFlag('Title only', 'flag-warn', status.reason));
  else if (tab.discarded && asleepFlag) end.appendChild(makeFlag('Asleep', '', 'Sieve wakes this tab in the background when it needs to read it.'));
  if (tab.pinned) end.appendChild(makeFlag('Pinned'));

  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'jump-btn';
  jump.textContent = '↗';
  jump.title = 'Go to this tab';
  jump.setAttribute('aria-label', `Go to ${tab.title || url}`);
  jump.dataset.jumpTabId = String(tab.id);
  end.appendChild(jump);

  row.append(cb, fav, text, end);
  li.appendChild(row);
  return li;
}

// The list, top to bottom: awake tabs (the one you are viewing first), tab
// groups (the one holding the current tab first), asleep tabs, then other
// Vivaldi workspaces. Asleep tabs fold away when there are more than a few.
function renderTabs() {
  const list = els.tabList;
  const q = findQuery();
  list.textContent = '';
  state.groupMembers = new Map();
  let shown = 0;

  const addTabs = (box, tabs, opts) => {
    for (const t of tabs) {
      const li = makeTabItem(t, opts);
      const hit = tabMatches(t, q);
      li.hidden = !hit;
      if (hit) shown += 1;
      box.appendChild(li);
    }
  };
  const addHeader = (parent, key, label, tabs, opts, defaultFolded) => {
    state.groupMembers.set(key, tabs);
    const folded = !q && isFolded(key, defaultFolded);
    const { li, box } = makeGroupHeader(key, label, tabs.length, { ...opts, folded });
    li.hidden = Boolean(q) && !tabs.some((t) => tabMatches(t, q));
    parent.appendChild(li);
    return box;
  };
  const groupLabel = (tab) => (state.tabGroups.get(tab.groupId) || {}).title || 'Unnamed group';
  const groupColor = (tab) => (state.tabGroups.get(tab.groupId) || {}).color;
  const groupCollapsed = (tab) => (state.tabGroups.get(tab.groupId) || {}).collapsed === true;

  const here = state.tabs.filter((t) => workspaceOf(t) === state.currentWs);
  const ungrouped = here.filter((t) => !groupKeyOf(t));
  const awake = ungrouped.filter((t) => !isAsleep(t)).sort((a, b) => Number(b.active) - Number(a.active));
  const asleep = ungrouped.filter((t) => isAsleep(t));
  const activeTab = here.find((t) => t.active);
  const activeKey = activeTab ? groupKeyOf(activeTab) : '';
  const groupKeys = [];
  for (const t of here) {
    const k = groupKeyOf(t);
    if (k && !groupKeys.includes(k)) groupKeys.push(k);
  }
  if (activeKey) groupKeys.sort((a, b) => Number(b === activeKey) - Number(a === activeKey));

  const asleepHead = asleep.length > 0 && (awake.length > 0 || groupKeys.length > 0);
  const awakeHead = awake.length > 0 && asleepHead;

  if (awakeHead) addTabs(addHeader(list, 'sec:awake', 'Awake', awake, { kind: 'section' }, false), awake);
  else addTabs(list, awake);
  for (const k of groupKeys) {
    const tabs = here.filter((t) => groupKeyOf(t) === k);
    addTabs(addHeader(list, k, groupLabel(tabs[0]), tabs, { color: groupColor(tabs[0]) }, groupCollapsed(tabs[0]) && k !== activeKey), tabs);
  }
  if (asleepHead) addTabs(addHeader(list, 'sec:asleep', 'Asleep', asleep, { kind: 'section' }, asleep.length > 5), asleep, { asleepFlag: false });
  else addTabs(list, asleep);

  // Other Vivaldi workspaces, in tab order, each with its own groups.
  const wsOrder = [];
  for (const t of state.tabs) {
    const ws = workspaceOf(t);
    if (ws !== state.currentWs && !wsOrder.includes(ws)) wsOrder.push(ws);
  }
  wsOrder.forEach((ws, i) => {
    const tabs = state.tabs.filter((t) => workspaceOf(t) === ws);
    const wsBox = addHeader(list, `ws:${ws}`, wsOrder.length === 1 ? 'Other workspace' : `Other workspace ${i + 1}`, tabs, { kind: 'workspace' }, true);
    let lastGroup = '';
    let groupBox = null;
    for (const t of tabs) {
      const gk = groupKeyOf(t);
      if (gk && gk !== lastGroup) {
        const gTabs = tabs.filter((x) => groupKeyOf(x) === gk);
        groupBox = addHeader(wsBox, gk, groupLabel(t), gTabs, { color: groupColor(t) }, groupCollapsed(t));
      }
      lastGroup = gk;
      addTabs(gk ? groupBox : wsBox, [t]);
    }
  });

  els.tabsEmpty.hidden = state.tabs.length > 0;
  els.tabsNoMatch.hidden = !q || shown > 0;
  els.tabFindWrap.hidden = state.tabs.length < 10 && !q;
  updateTabCounts();
}

function toggleFold(btn, force) {
  const li = btn.closest('li.tab-group');
  if (!li) return;
  const folded = force === undefined ? !li.classList.contains('is-folded') : force;
  state.folds.set(btn.dataset.foldKey, folded);
  li.classList.toggle('is-folded', folded);
  const box = li.querySelector(':scope > .group-tabs');
  if (box) box.hidden = folded;
  btn.setAttribute('aria-expanded', String(!folded));
  const mark = btn.querySelector('.fold-mark');
  if (mark) mark.textContent = folded ? '+' : '-';
}

// Fold the whole list down to a one-line summary of what is ticked.
function applyListFold() {
  const folded = state.listFolded;
  els.tabsBody.hidden = folded;
  els.tabsSummary.hidden = !folded;
  els.tabsFold.setAttribute('aria-expanded', String(!folded));
  els.tabsFoldMark.textContent = folded ? '+' : '-';
  renderTabsSummary();
}

function setListFolded(folded, { save = true } = {}) {
  state.listFolded = folded;
  applyListFold();
  if (save) chrome.storage.local.set({ tabListFolded: folded }).catch(() => {});
}

function renderTabsSummary() {
  if (!els.tabsSummary || els.tabsSummary.hidden) return;
  const ticked = checkedTabs();
  const names = ticked.slice(0, 2).map((t) => truncate(t.title || domainOf(tabUrl(t)), 48));
  const more = ticked.length - names.length;
  els.tabsSummaryText.textContent = !ticked.length
    ? 'No tabs ticked.'
    : ticked.length === state.tabs.length && ticked.length > 2
    ? `All ${ticked.length} tabs ticked.`
    : `Ticked: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
  els.tabsShowAll.textContent = `Show all ${plural(state.tabs.length, 'tab')}`;
}

function setTabStatus(tabId, kind, reason = '') {
  if (kind) state.tabStatus.set(tabId, { kind, reason });
  else state.tabStatus.delete(tabId);
  renderTabs();
}

function makeFlag(text, extraClass = '', title = '') {
  const f = document.createElement('span');
  f.className = `flag ${extraClass}`.trim();
  f.textContent = text;
  if (title) f.title = title;
  return f;
}

function updateTabCounts() {
  const total = state.tabs.length;
  const n = checkedTabs().length;
  els.tabsCount.textContent = `${n} selected`;
  els.tabsCount.title = `${n} of ${total} tabs selected`;
  const q = findQuery();
  const shownTabs = selectScope();
  const all = shownTabs.length > 0 && shownTabs.every((t) => state.checked.has(t.id));
  els.selectAll.textContent = all ? (q ? 'Clear shown' : 'Clear') : (q ? 'Select shown' : 'Select all');
  els.selectAll.dataset.mode = all ? 'clear' : 'all';
  els.selectAll.hidden = total < 2;
  els.tabList.querySelectorAll('.tab-row').forEach((row) => {
    const on = state.checked.has(Number(row.dataset.tabId));
    row.classList.toggle('is-checked', on);
    const cb = row.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = on;
  });
  els.tabList.querySelectorAll('input[data-group-key]').forEach((cb) => {
    const tabs = tabsInGroupKey(cb.dataset.groupKey);
    const on = tabs.filter((t) => state.checked.has(t.id)).length;
    cb.checked = tabs.length > 0 && on === tabs.length;
    cb.indeterminate = on > 0 && on < tabs.length;
  });
  els.tabList.querySelectorAll('.group-count[data-count-key]').forEach((el) => {
    const tabs = tabsInGroupKey(el.dataset.countKey);
    const on = tabs.filter((t) => state.checked.has(t.id)).length;
    el.textContent = on ? `${on}/${tabs.length}` : String(tabs.length);
    el.title = on ? `${on} of ${tabs.length} tabs ticked` : `${plural(tabs.length, 'tab')}`;
  });
  renderTabsSummary();
  updateRunControls();
}

// Tab ids of the rows on screen from one row to another, both included, in
// list order. Rows inside folded groups are not on screen, so they are skipped.
function visibleRangeIds(fromId, toId) {
  const ids = [...els.tabList.querySelectorAll('.tab-row')]
    .filter((row) => row.offsetParent !== null)
    .map((row) => Number(row.dataset.tabId));
  const a = ids.indexOf(fromId);
  const b = ids.indexOf(toId);
  if (a < 0 || b < 0) return [toId];
  return ids.slice(Math.min(a, b), Math.max(a, b) + 1);
}

// After Save & close, the note on screen belongs to tabs that are gone (it is
// kept in Closed tabs). The next tick or SHOW ALL TABS starts a new job,
// so the old note and its "Closed N tabs" notice leave the screen.
function clearClosedResult() {
  if (!state.resultClosed || state.running) return;
  state.resultClosed = false;
  state.result = { markdown: '', meta: null };
  state.notes = [];
  state.error = '';
  state.errorAction = null;
  if (state.notice && state.notice.action === 'undo-close') state.notice = null;
  renderNotes();
  renderOutput();
  setStatus('Ready');
  chrome.storage.local.remove('lastResult').catch(() => {});
}

/* =========================================================================
   Section B: highlight tray
   ========================================================================= */

function renderTray({ freshIds = [] } = {}) {
  const list = els.trayList;
  list.textContent = '';
  const items = [...state.tray].reverse();
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'tray-item' + (freshIds.includes(item.id) ? ' fresh' : '');

    const body = document.createElement('div');
    const quote = document.createElement('blockquote');
    quote.className = 'tray-quote';
    quote.textContent = item.text;
    quote.title = item.text;
    const meta = document.createElement('div');
    meta.className = 'tray-meta';
    if (/^(https?|file):/i.test(item.url || '')) {
      const a = document.createElement('a');
      a.href = item.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = item.title || domainOf(item.url);
      meta.append(a, document.createTextNode(` / ${domainOf(item.url)} / ${formatShortDate(item.timestamp)}`));
    } else {
      meta.textContent = `${item.title || 'Untitled'} / ${formatShortDate(item.timestamp)}`;
    }
    body.append(quote, meta);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn';
    del.textContent = '[x]';
    del.title = 'Delete this quote';
    del.setAttribute('aria-label', 'Delete this quote');
    del.dataset.trayId = String(item.id);

    li.append(body, del);
    list.appendChild(li);
  }
  const count = state.tray.length;
  els.trayCount.textContent = `${count} saved`;
  els.trayEmpty.hidden = count > 0;
  els.trayList.hidden = count === 0;
  els.clearTray.hidden = count === 0;
  // The section shows only once there is a quote; How it works tells how.
  els.trayPanel.hidden = count === 0;
  updateRunControls();
}

function flashPanel(panel) {
  panel.classList.remove('flash');
  void panel.offsetWidth;
  panel.classList.add('flash');
}

/* =========================================================================
   Mode selector + run controls
   ========================================================================= */

function planRun() {
  const mode = state.settings.outputMode;
  const tabs = checkedTabs();
  const trayCount = state.tray.length;
  const multi = tabs.length > 1;
  return { mode, tabs, trayCount, multi };
}

// While a note is being written, the main button shows how far along it is
// and stops the run when pressed.
function renderRunButton() {
  const total = Math.max(1, state.runTotal);
  const step = Math.min(total, Math.max(1, state.runStep));
  const where = total > 1 ? (step < total ? `tab ${step} of ${total - 1}` : 'Last step') : '';
  els.closeTabsLabel.textContent = `Writing the note${where ? ` (${where})` : ''}... Esc to stop`;
  els.closeTabsBtn.title = 'Press, or press Esc, to stop. Nothing is closed until the note is done.';
}

const FORMAT_DESC = {
  synthesis: 'Where the tabs agree, where they conflict, and the key facts. With one tab you get a summary of that page.',
  actions: 'Only concrete tasks (- [ ]), requirements and due dates.',
  claims: 'Facts and numbers in a table, each with its source link.',
  dump: 'Titles, links, page details and your quotes. No AI involved.'
};

// Rough model size in billions of parameters, from the model name or file size.
function modelSizeB() {
  const s = state.settings;
  const name = s.provider === 'ollama' ? s.ollamaModel : (s.provider === 'openai' ? s.openaiModel : '');
  const m = String(name || '').toLowerCase().match(/(\d+(?:\.\d+)?)b(?![a-z])/);
  if (m) return parseFloat(m[1]);
  const bytes = state.ollamaSizes && state.ollamaSizes[name];
  if (s.provider === 'ollama' && bytes) return Math.max(0.5, bytes / 1e9 / 0.6);
  return null;
}

function formatSeconds(sec) {
  if (sec < 60) return `~${Math.max(5, Math.round(sec / 5) * 5)}s`;
  return `~${Math.round(sec / 60)} min`;
}

// Workload estimate shown under the run button, e.g.
// "4 tabs • 1 quote • about 40s on local 3B"
// True when the chosen format needs AI and the chosen provider can't answer.
function noAiForMode(mode) {
  return Boolean(MODES[mode] && MODES[mode].ai) && ['offline', 'no-models', 'not-set', 'unavailable'].includes(state.connection);
}

function estimateWorkload(plan, { counts = true, where: showWhere = true } = {}) {
  const n = plan.tabs.length;
  const q = plan.trayCount;
  if (!n && !q) return '';
  const parts = [];
  if (counts && n) parts.push(plural(n, 'tab'));
  if (q) parts.push(plural(q, 'quote'));
  if (!MODES[plan.mode].ai) return [...parts, 'instant, no AI'].join(' • ');
  const calls = n > 1 ? n + 1 : 1;
  const inTokens = n > 1
    ? n * (LIMITS.mapTabChars / 4 + 120) + n * 200 + q * 60 + 500
    : (n ? LIMITS.singleTabChars / 4 : 0) + q * 60 + 500;
  const outTokens = n > 1 ? n * 200 + 650 : 650;
  const s = state.settings;
  let gen;
  let prefill;
  let overhead;
  let where;
  if (s.provider === 'builtin') {
    gen = 20; prefill = 250; overhead = 1.2; where = 'Chrome AI';
  } else if (s.provider === 'openai') {
    const b = modelSizeB();
    gen = b && b > 30 ? 35 : 60; prefill = 2500; overhead = 0.8;
    where = truncate(String(s.openaiModel || 'your server').split('/').pop(), 20);
  } else {
    const b = modelSizeB();
    const size = b || 4;
    gen = size <= 2 ? 70 : size <= 4.5 ? 45 : size <= 9 ? 28 : size <= 15 ? 14 : 7;
    prefill = gen * 12; overhead = 0.5;
    where = b ? `local ${b < 10 ? Number(b.toFixed(1)) : Math.round(b)}B` : 'local model';
  }
  const seconds = inTokens / prefill + outTokens / gen + calls * overhead;
  parts.push(`about ${formatSeconds(seconds).replace('~', '')}${showWhere ? ` on ${where}` : ''}`);
  return parts.join(' • ');
}

// The main button does the whole job in one press: it writes the note (unless
// one for these tabs is already on screen, or no AI is set up), saves it in
// Closed tabs and closes the tabs. Under More options, the other kinds of
// note and a button that writes the note without closing anything.
function closePlan(plan) {
  const covered = plan.tabs.length > 0 && resultCovers(plan.tabs);
  const writes = !covered && Boolean(MODES[plan.mode].ai) && !noAiForMode(plan.mode);
  return { covered, writes };
}

function updateRunControls() {
  if (!els.runBtn) return;
  const plan = planRun();
  const n = plan.tabs.length;
  const q = plan.trayCount;
  els.formatDesc.textContent = FORMAT_DESC[plan.mode];
  if (state.running) {
    els.closeTabsBtn.disabled = false;
    els.closeTabsBtn.classList.add('is-running');
    renderRunButton();
    els.runBtn.disabled = true;
    els.workload.hidden = true;
    return;
  }
  els.closeTabsBtn.classList.remove('is-running');
  const { covered, writes } = closePlan(plan);
  els.closeTabsLabel.textContent = !n
    ? 'Tick a tab to start'
    : `${covered || writes ? 'Save note' : 'Save links'} & close ${plural(n, 'tab')}`;
  els.closeTabsBtn.disabled = n === 0;
  els.closeTabsBtn.title = covered
    ? 'Saves the note on screen in Closed tabs, then closes the tabs.'
    : writes
    ? 'Writes a note of the ticked tabs, saves it in Closed tabs, then closes the tabs. Nothing is closed if the note fails.'
    : 'Saves the titles, links and your quotes in Closed tabs, then closes the tabs. You can reopen them any time.';

  let line = '';
  if (n && covered) line = 'Saves the note on screen.';
  else if (n && writes) line = `${MODES[plan.mode].label} note • ${estimateWorkload(plan, { counts: false, where: false })}`;
  else if (n && noAiForMode(plan.mode)) line = 'No AI is set up, so the note lists the links and quotes. Settings has free AI options.';
  else if (n) line = estimateWorkload(plan, { counts: false });
  els.workload.textContent = line;
  els.workload.title = n && writes ? estimateWorkload(plan) : '';
  els.workload.hidden = !line;

  // Under More options: write the note and keep the tabs open.
  if (noAiForMode(plan.mode) && (n > 0 || q > 0)) {
    els.runBtn.textContent = 'Set up AI first';
    els.runBtn.disabled = false;
    els.runBtn.title = 'Opens Settings, where you can pick an AI.';
  } else {
    els.runBtn.textContent = n > 0 || !q ? 'Write the note, keep the tabs' : `Write a note of ${plural(q, 'quote')}`;
    els.runBtn.disabled = n === 0 && q === 0;
    els.runBtn.title = 'Shortcut: Ctrl+Enter (Cmd+Enter on Mac)';
  }
}

function setMoreOpen(open, { save = true } = {}) {
  state.moreOpen = open;
  els.morePanel.hidden = !open;
  els.moreToggle.setAttribute('aria-expanded', String(open));
  els.moreMark.textContent = open ? '-' : '+';
  if (save) chrome.storage.local.set({ moreOptionsOpen: open }).catch(() => {});
}

function setRunning(running, controller = null) {
  state.running = running;
  state.controller = running ? controller : null;
  if (!running) { state.runStep = 0; state.runTotal = 0; }
  els.output.setAttribute('aria-busy', running ? 'true' : 'false');
  document.querySelectorAll('input[name="outputMode"]').forEach((r) => { r.disabled = running; });
  updateRunControls();
  updateExportButtons();
}

function setRunStep(step, total) {
  state.runStep = step;
  state.runTotal = total;
  if (state.running) renderRunButton();
}

/* =========================================================================
   Page extraction (injected on demand with chrome.scripting.executeScript)
   Must be fully self-contained: it is serialized and run inside the page.
   ========================================================================= */

function sievePageExtractor(maxChars, includeLinks) {
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'NAV', 'FOOTER', 'ASIDE', 'SVG', 'CANVAS',
    'IFRAME', 'OBJECT', 'EMBED', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'DIALOG', 'VIDEO', 'AUDIO', 'MAP']);
  const SKIP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'dialog',
    'alertdialog', 'menu', 'menubar', 'toolbar']);
  const BLOCK_TAGS = new Set(['ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIGCAPTION',
    'FIGURE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'OL', 'P', 'PRE', 'SECTION',
    'SUMMARY', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'UL', 'CAPTION']);

  const meta = (selector) => {
    const el = document.querySelector(selector);
    return el ? (el.getAttribute('content') || '').trim() : '';
  };
  const metaAll = (selector) => Array.from(document.querySelectorAll(selector))
    .map((el) => (el.getAttribute('content') || '').trim())
    .filter(Boolean);

  const hardLimit = Math.max(4000, maxChars * 2);
  const parts = [];
  let length = 0;
  const push = (s) => { parts.push(s); length += s.length; };

  const isHidden = (el) => {
    if (el.hidden) return true;
    if (typeof el.checkVisibility === 'function') {
      const visible = el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
      if (!visible) {
        // display: contents has no box but its children render.
        return getComputedStyle(el).display !== 'contents';
      }
      return false;
    }
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };

  const walk = (node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (length > hardLimit) return;
      if (child.nodeType === Node.TEXT_NODE) {
        const t = child.nodeValue;
        if (t) push(t.trim() ? t : ' ');
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = child.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) continue;
      const role = child.getAttribute('role');
      if (role && SKIP_ROLES.has(role)) continue;
      if (isHidden(child)) continue;
      if (tag === 'BR') { push('\n'); continue; }
      if (tag === 'IMG') continue;
      const block = BLOCK_TAGS.has(tag);
      if (block) push('\n');
      if (/^H[1-6]$/.test(tag)) push('\n' + '#'.repeat(Number(tag[1])) + ' ');
      else if (tag === 'LI') push('- ');
      else if (tag === 'TD' || tag === 'TH') push(' | ');
      walk(child);
      if (block) push('\n');
    }
  };

  const textLength = (el) => (el.textContent || '').replace(/\s+/g, ' ').length;
  const body = document.body || document.documentElement;
  const bodyLength = textLength(body);
  let root = body;
  let bestLength = 0;
  for (const c of document.querySelectorAll('article, main, [role="main"], [itemprop="articleBody"]')) {
    const l = textLength(c);
    if (l > bestLength) { bestLength = l; if (l >= 600 && l >= bodyLength * 0.2) root = c; }
  }
  walk(root);

  let text = parts.join('')
    .replace(/[ \t ​]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .split('\n')
    .map((line) => (/^[-|#\s]*$/.test(line) ? '' : line.replace(/^\|\s*/, '')))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const fullLength = text.length;
  let truncated = length > hardLimit;
  if (text.length > maxChars) {
    let cut = text.lastIndexOf(' ', maxChars);
    if (cut < maxChars * 0.8) cut = maxChars;
    text = text.slice(0, cut).trim() + ' …';
    truncated = true;
  }

  let links = [];
  if (includeLinks) {
    const seen = new Set();
    for (const a of root.querySelectorAll('a[href]')) {
      if (links.length >= 60) break;
      const href = a.href;
      if (!/^https?:/i.test(href) || seen.has(href)) continue;
      if (href.split('#')[0] === location.href.split('#')[0]) continue;
      const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (label.length < 3 || label.length > 140) continue;
      seen.add(href);
      links.push({ text: label, href });
    }
  }

  const timeEl = document.querySelector('time[datetime]');
  const bylineEl = document.querySelector('[rel="author"], [itemprop="author"], .byline, .author');
  return {
    title: (document.title || meta('meta[property="og:title"]') || '').trim(),
    url: location.href,
    description: meta('meta[name="description"]') || meta('meta[property="og:description"]'),
    byline: meta('meta[name="author"]') || meta('meta[property="article:author"]') ||
      (bylineEl ? (bylineEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : ''),
    published: meta('meta[property="article:published_time"]') || meta('meta[name="citation_publication_date"]') ||
      meta('meta[name="citation_date"]') || meta('meta[name="date"]') || (timeEl ? timeEl.getAttribute('datetime') : ''),
    siteName: meta('meta[property="og:site_name"]'),
    doi: meta('meta[name="citation_doi"]') || meta('meta[name="dc.identifier"]'),
    citation: {
      title: meta('meta[name="citation_title"]'),
      authors: metaAll('meta[name="citation_author"]').slice(0, 12),
      journal: meta('meta[name="citation_journal_title"]') || meta('meta[name="citation_conference_title"]'),
      year: (meta('meta[name="citation_publication_date"]') || meta('meta[name="citation_date"]')).slice(0, 4)
    },
    lang: document.documentElement.lang || '',
    text,
    truncated,
    fullLength,
    links
  };
}

function sievePageMetaExtractor() {
  const meta = (selector) => {
    const el = document.querySelector(selector);
    return el ? (el.getAttribute('content') || '').trim() : '';
  };
  const timeEl = document.querySelector('time[datetime]');
  return {
    title: (document.title || '').trim(),
    url: location.href,
    description: meta('meta[name="description"]') || meta('meta[property="og:description"]'),
    byline: meta('meta[name="author"]') || meta('meta[property="article:author"]') || meta('meta[name="citation_author"]'),
    published: meta('meta[property="article:published_time"]') || meta('meta[name="citation_publication_date"]') ||
      meta('meta[name="date"]') || (timeEl ? timeEl.getAttribute('datetime') : ''),
    siteName: meta('meta[property="og:site_name"]'),
    doi: meta('meta[name="citation_doi"]')
  };
}

function sieveError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves true once the tab finishes loading, false on timeout or close.
function waitForTabComplete(tabId, ms, { skipInitialCheck = false } = {}) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(ok);
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') finish(true); };
    const onRemoved = (id) => { if (id === tabId) finish(false); };
    const timer = setTimeout(() => finish(false), ms);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (!skipInitialCheck) {
      chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete' && !t.discarded) finish(true); }).catch(() => finish(false));
    }
  });
}

// Reloads a sleeping (discarded or frozen) tab in the background. The tab is
// never activated, so focus stays where the user left it.
async function wakeTab(tab) {
  setTabStatus(tab.id, 'waking');
  try {
    const loaded = waitForTabComplete(tab.id, LIMITS.wakeTimeoutMs, { skipInitialCheck: true });
    await chrome.tabs.reload(tab.id);
    const ok = await loaded;
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    if (!fresh || (!ok && fresh.status !== 'complete')) return null;
    await sleep(300); // let late scripts settle before reading
    return fresh;
  } catch {
    return null;
  } finally {
    const s = state.tabStatus.get(tab.id);
    if (s && s.kind === 'waking') setTabStatus(tab.id, null);
  }
}

function classifyScriptError(err, url) {
  const msg = String(err && err.message || err);
  if (/^file:/i.test(url) || /Cannot access contents of url "file/i.test(msg)) {
    return sieveError('FILE_ACCESS', 'Reading local files needs "Allow access to file URLs" turned on for Sieve in chrome://extensions.');
  }
  if (/No tab with id/i.test(msg)) return sieveError('GONE', 'This tab was closed.');
  if (/error page/i.test(msg)) return sieveError('RESTRICTED', 'The tab is showing an error page.');
  if (/Cannot access|must request permission|host permission|Cannot be scripted|extensions gallery/i.test(msg)) {
    return sieveError('NO_ACCESS', 'Sieve does not have permission to read this site yet.');
  }
  return sieveError('READ_FAILED', `Could not read this tab: ${msg}`);
}

async function runExtractor(tab, maxChars, includeLinks, ms) {
  const url = tabUrl(tab);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(sieveError('TIMEOUT', 'The tab did not respond.')), ms);
  });
  let results;
  try {
    results = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId: tab.id }, func: sievePageExtractor, args: [maxChars, includeLinks] }),
      timeout
    ]);
  } catch (err) {
    if (err && err.code === 'TIMEOUT') throw err;
    throw classifyScriptError(err, url);
  } finally {
    clearTimeout(timer);
  }
  const page = results && results[0] && results[0].result;
  if (!page) throw sieveError('EMPTY', 'The page returned no readable content.');
  page.text = page.text || '';
  if (page.text.length < 40) page.thin = true;
  return page;
}

// Reads one tab. Wakes it first if Chrome put it to sleep, and retries once
// after a background reload if the page is frozen and does not answer.
async function extractFromTab(tab, maxChars, includeLinks, signal) {
  let fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!fresh) throw sieveError('GONE', 'This tab was closed.');
  const url = tabUrl(fresh);
  if (!isScriptableUrl(url)) throw sieveError('RESTRICTED', `Chrome does not let extensions read ${domainOf(url) || 'this kind of page'}.`);
  if (fresh.discarded) {
    fresh = await wakeTab(fresh);
    if (!fresh) throw sieveError('WAKE_FAILED', 'This tab was asleep and did not wake up in time.');
  } else if (fresh.status === 'loading') {
    setTabStatus(fresh.id, 'waking');
    await waitForTabComplete(fresh.id, LIMITS.wakeTimeoutMs);
    setTabStatus(fresh.id, null);
  }
  throwIfAborted(signal);
  try {
    return await runExtractor(fresh, maxChars, includeLinks, Math.round(LIMITS.scriptTimeoutMs / 2));
  } catch (err) {
    if (err.code !== 'TIMEOUT') throw err;
  }
  throwIfAborted(signal);
  fresh = await wakeTab(fresh);
  if (!fresh) throw sieveError('WAKE_FAILED', 'This tab was frozen and did not reload in time.');
  return runExtractor(fresh, maxChars, includeLinks, LIMITS.scriptTimeoutMs);
}

// Page details (author, date, summary, DOI) for Links & Quotes Only. Never
// wakes a tab or asks for access; `skipped` says why details are missing.
async function extractMetaFromTab(tab) {
  const fallback = { title: tab.title || tabUrl(tab), url: tabUrl(tab), description: '', byline: '', published: '', siteName: '', doi: '', skipped: '' };
  if (!isScriptableUrl(tabUrl(tab))) return fallback;
  if (tab.discarded) return { ...fallback, skipped: 'asleep' };
  let timer;
  try {
    const [res] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId: tab.id }, func: sievePageMetaExtractor }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LIMITS.metaTimeoutMs); })
    ]);
    return res && res.result ? { ...fallback, ...res.result, title: res.result.title || fallback.title } : fallback;
  } catch (err) {
    const code = err && err.message === 'timeout' ? 'TIMEOUT' : classifyScriptError(err, tabUrl(tab)).code;
    return { ...fallback, skipped: code === 'NO_ACCESS' ? 'access' : '' };
  } finally {
    clearTimeout(timer);
  }
}

const TITLE_ONLY = '(Content inaccessible - title only)';

function titleOnlyLines(notes) {
  const limited = notes.filter((n) => n.status === 'limited');
  if (!limited.length) return '';
  const items = limited.map((n) => `- [${cleanLinkText(n.title)}](${n.url}) ${TITLE_ONLY}`).join('\n');
  return `\n\n### Not read\n\n${items}\n`;
}

/* =========================================================================
   Permissions (optional host access, asked for only when needed)
   ========================================================================= */

const ALL_SITES = '<all_urls>';

async function refreshGrantedOrigins() {
  try {
    const p = await chrome.permissions.getAll();
    state.grantedOrigins = p.origins || [];
  } catch {
    state.grantedOrigins = [];
  }
}

function hasAllSites() {
  return state.grantedOrigins.some((o) => o === ALL_SITES || o === '*://*/*');
}

function originPattern(base) {
  try {
    const u = new URL(base);
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

function isOriginCovered(pattern) {
  if (!pattern || hasAllSites()) return true;
  const host = pattern.split('/')[2];
  return state.grantedOrigins.some((o) => o === pattern || (o.split('/')[0] === pattern.split('/')[0] && o.split('/')[2] === host));
}

// Must be called before the first await of a click handler, so Chrome still
// treats it as a user action. Resolves true when nothing needed asking.
function requestOrigins(origins) {
  const wanted = origins.filter((o) => o && !isOriginCovered(o));
  if (!wanted.length) return Promise.resolve(true);
  return chrome.permissions.request({ origins: wanted }).catch(() => false);
}

function showAccessNotice() {
  state.notice = {
    lines: [
      'Chrome needs your OK before Sieve can read a page.',
      'Allow it once and Sieve can read any tab you tick. Pages are read on this computer and only go to the AI provider you picked.'
    ],
    actionLabel: 'Allow reading tabs',
    action: 'grant-all'
  };
}

/* =========================================================================
   Paper lookups (opt-in: Settings > "Look up papers")
   ========================================================================= */

// When a ticked tab is a scholarly paper, Sieve can look it up and add a
// citation, the authors, year, venue and abstract to the note. It is off by
// default, because it is the one thing that leaves the browser: only the
// paper's DOI, arXiv ID or PubMed ID is sent, never the page or the URL.
// Semantic Scholar is asked first, in one batch request. If it is busy or
// down (its free API often answers 429), OpenAlex is asked instead.
// Any failure is quiet: the note is written as it would be without lookups.

const PAPER_ORIGINS = ['https://api.semanticscholar.org/*', 'https://api.openalex.org/*'];
const PAPER_LIMITS = { maxPapers: 25, timeoutMs: 8000, abstractChars: 1500, maxAuthors: 50 };
const S2_FIELDS = 'title,authors,year,venue,journal,publicationDate,externalIds,abstract';

function cleanDoi(value) {
  let s = String(value || '').trim();
  try { s = decodeURIComponent(s); } catch { /* keep as is */ }
  const m = s.match(/\b(10\.\d{4,9}\/[^\s"'<>?#]+)/);
  if (!m) return '';
  return m[1].replace(/[.,;:)\]]+$/, '');
}

// The paper behind a URL, from the address alone: arXiv, doi.org, PubMed,
// bioRxiv/medRxiv, and publisher pages with /doi/10.x in the path.
function paperIdFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^www\./, '');
  const path = u.pathname;
  if (/(^|\.)arxiv\.org$/.test(host)) {
    const m = path.match(/^\/(?:abs|pdf|html)\/((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(?:v\d+)?(?:\.pdf)?\/?$/i);
    return m ? { kind: 'arxiv', id: m[1] } : null;
  }
  if (host === 'doi.org' || host === 'dx.doi.org') {
    const doi = cleanDoi(path.slice(1));
    return doi ? { kind: 'doi', id: doi } : null;
  }
  if (host === 'pubmed.ncbi.nlm.nih.gov') {
    const m = path.match(/^\/(\d{1,9})\/?$/);
    return m ? { kind: 'pmid', id: m[1] } : null;
  }
  if (host === 'biorxiv.org' || host === 'medrxiv.org') {
    const m = path.match(/\/content\/(10\.1101\/(?:\d{4}\.\d{2}\.\d{2}\.)?\d{6,})/);
    return m ? { kind: 'doi', id: m[1] } : null;
  }
  const m = path.match(/\/doi\/(?:abs\/|full\/|pdf\/|epdf\/|book\/)?(10\.\d{4,9}\/.+)$/);
  if (m) {
    const doi = cleanDoi(m[1].replace(/\/(?:full|abstract|pdf)$/, ''));
    if (doi) return { kind: 'doi', id: doi };
  }
  return null;
}

// URL first; else the DOI the page itself declares (citation_doi and friends).
function paperIdFor(url, pageDoi) {
  const fromUrl = paperIdFromUrl(url);
  if (fromUrl) return fromUrl;
  const doi = cleanDoi(pageDoi);
  return doi ? { kind: 'doi', id: doi } : null;
}

function paperKey(pid) {
  return `${pid.kind}:${pid.kind === 'doi' ? pid.id.toLowerCase() : pid.id}`;
}

function fetchWithTimeout(url, options, signal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), PAPER_LIMITS.timeoutMs);
  return fetch(url, { ...options, signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
    .finally(() => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    });
}

function oneLine(text) {
  return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function fromS2(p) {
  if (!p || !p.title) return null;
  const ext = p.externalIds || {};
  const journal = p.journal && p.journal.name ? p.journal.name : '';
  return {
    title: oneLine(p.title),
    authors: (p.authors || []).map((a) => oneLine(a && a.name)).filter(Boolean).slice(0, PAPER_LIMITS.maxAuthors),
    year: p.year || (p.publicationDate ? Number(String(p.publicationDate).slice(0, 4)) : null),
    venue: oneLine(journal || p.venue || ''),
    volume: p.journal && p.journal.volume ? String(p.journal.volume).trim() : '',
    pages: p.journal && p.journal.pages ? String(p.journal.pages).replace(/\s+/g, '') : '',
    doi: ext.DOI || '',
    arxiv: ext.ArXiv || '',
    pmid: ext.PubMed ? String(ext.PubMed) : '',
    abstract: oneLine(p.abstract),
    from: 'Semantic Scholar'
  };
}

// OpenAlex stores abstracts as { word: [positions] }.
function openAlexAbstract(index) {
  if (!index || typeof index !== 'object') return '';
  const words = [];
  for (const [word, spots] of Object.entries(index)) {
    for (const i of spots || []) if (Number.isInteger(i) && i >= 0 && i < 5000) words[i] = word;
  }
  return words.filter(Boolean).join(' ');
}

function fromOpenAlex(w, pid) {
  if (!w || !(w.display_name || w.title)) return null;
  const loc = w.primary_location || {};
  const src = loc.source || {};
  const ids = w.ids || {};
  const doi = cleanDoi(w.doi || '');
  const arxiv = pid.kind === 'arxiv' ? pid.id : ((doi.match(/^10\.48550\/arxiv\.(.+)$/i) || [])[1] || '');
  const biblio = w.biblio || {};
  const pages = biblio.first_page ? `${biblio.first_page}${biblio.last_page && biblio.last_page !== biblio.first_page ? `-${biblio.last_page}` : ''}` : '';
  return {
    title: oneLine(w.display_name || w.title),
    authors: (w.authorships || []).map((a) => oneLine(a && a.author && a.author.display_name)).filter(Boolean).slice(0, PAPER_LIMITS.maxAuthors),
    year: w.publication_year || null,
    venue: oneLine(src.display_name || ''),
    volume: biblio.volume ? String(biblio.volume) : '',
    pages,
    doi: /^10\.48550\//i.test(doi) ? '' : doi,
    arxiv,
    pmid: ids.pmid ? String(ids.pmid).replace(/\D/g, '') : '',
    abstract: oneLine(openAlexAbstract(w.abstract_inverted_index)),
    from: 'OpenAlex'
  };
}

function s2Id(pid) {
  return { doi: 'DOI:', arxiv: 'ARXIV:', pmid: 'PMID:' }[pid.kind] + pid.id;
}

// One request for every paper. Resolves to an array in the same order (null
// where Semantic Scholar has no match); rejects when the service is busy or down.
async function lookupS2(pids, signal) {
  const res = await fetchWithTimeout(`https://api.semanticscholar.org/graph/v1/paper/batch?fields=${S2_FIELDS}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: pids.map(s2Id) })
  }, signal);
  if (!res.ok) throw new Error(`Semantic Scholar answered ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('Semantic Scholar sent something unexpected');
  return pids.map((_, i) => fromS2(data[i]));
}

async function lookupOpenAlexOne(pid, signal) {
  const id = pid.kind === 'pmid' ? `pmid:${pid.id}` : `doi:${pid.kind === 'arxiv' ? `10.48550/arXiv.${pid.id}` : pid.id}`;
  const select = 'display_name,authorships,publication_year,primary_location,abstract_inverted_index,doi,ids,biblio';
  try {
    const res = await fetchWithTimeout(`https://api.openalex.org/works/${encodeURIComponent(id).replace(/%3A/gi, ':').replace(/%2F/gi, '/')}?select=${select}`, {}, signal);
    if (!res.ok) return null;
    return fromOpenAlex(await res.json(), pid);
  } catch (err) {
    if (signal && signal.aborted) throw err;
    return null;
  }
}

// seeds: [{ url, title, doi }] for the tabs in the note. Resolves to
// { papers: Map(url -> paper), failed } and never rejects except on Stop.
async function lookupPapers(seeds, signal) {
  const byKey = new Map();
  for (const s of seeds) {
    const pid = paperIdFor(s.url, s.doi);
    if (!pid) continue;
    const key = paperKey(pid);
    if (!byKey.has(key)) {
      if (byKey.size >= PAPER_LIMITS.maxPapers) continue;
      byKey.set(key, { pid, urls: [] });
    }
    byKey.get(key).urls.push(s.url);
  }
  const papers = new Map();
  if (!byKey.size) return { papers, failed: false, found: 0, asked: 0 };
  const entries = [...byKey.values()];
  let found = [];
  let s2Failed = false;
  try {
    found = await lookupS2(entries.map((e) => e.pid), signal);
  } catch (err) {
    if (signal && signal.aborted) throw err;
    console.warn('[Sieve] Semantic Scholar lookup failed:', err && err.message ? err.message : err);
    s2Failed = true;
    found = entries.map(() => null);
  }
  // Papers Semantic Scholar couldn't give (busy, or no match): try OpenAlex.
  const missing = entries.map((e, i) => (found[i] ? -1 : i)).filter((i) => i >= 0);
  if (missing.length) {
    const more = await Promise.all(missing.map((i) => lookupOpenAlexOne(entries[i].pid, signal)));
    missing.forEach((i, j) => { found[i] = more[j]; });
  }
  entries.forEach((e, i) => {
    if (!found[i]) return;
    const paper = { ...found[i] };
    if (e.pid.kind === 'arxiv' && !paper.arxiv) paper.arxiv = e.pid.id;
    if (e.pid.kind === 'doi' && !paper.doi) paper.doi = e.pid.id;
    for (const url of e.urls) papers.set(url, paper);
  });
  const got = found.filter(Boolean).length;
  return { papers, failed: s2Failed && !got, found: got, asked: entries.length };
}

// "Ashish Vaswani" -> { family: 'Vaswani', given: 'Ashish' }. Keeps particles
// like "van der" with the family name.
function splitName(name) {
  const parts = oneLine(name).split(' ').filter(Boolean);
  if (parts.length < 2) return { family: parts[0] || '', given: '' };
  let i = parts.length - 1;
  while (i > 1 && /^(van|von|der|den|de|del|della|di|da|du|la|le|dos|das|bin|al|ter|ten)$/i.test(parts[i - 1])) i -= 1;
  return { family: parts.slice(i).join(' '), given: parts.slice(0, i).join(' ') };
}

function initials(given) {
  return given.split(/\s+/).filter(Boolean).map((g) => g.split('-').map((h) => (h[0] ? `${h[0].toUpperCase()}.` : '')).join('-')).join(' ');
}

function paperLink(p) {
  if (p.doi) return `https://doi.org/${p.doi}`;
  if (p.arxiv) return `https://arxiv.org/abs/${p.arxiv}`;
  if (p.pmid) return `https://pubmed.ncbi.nlm.nih.gov/${p.pmid}/`;
  return '';
}

// An APA-style reference line. Up to 20 authors are listed, as APA 7 does.
function paperCitation(p) {
  const names = p.authors.map((n) => {
    const { family, given } = splitName(n);
    return given ? `${family}, ${initials(given)}` : family;
  });
  let authors = '';
  if (names.length > 20) authors = `${names.slice(0, 19).join(', ')}, ... ${names[names.length - 1]}`;
  else if (names.length > 1) authors = `${names.slice(0, -1).join(', ')}, & ${names[names.length - 1]}`;
  else authors = names[0] || '';
  const year = p.year ? `(${p.year})` : '(n.d.)';
  const title = p.title.replace(/[[\]*_]/g, '').replace(/([^.?!])$/, '$1.');
  const venue = p.venue || (p.arxiv ? 'arXiv' : '');
  let where = venue ? `*${venue.replace(/[*_[\]]/g, '')}*` : '';
  if (where && p.volume) where += `, ${p.volume}`;
  if (where && p.pages) where += `, ${p.pages}`;
  if (where) where += '.';
  return [authors ? `${authors.replace(/\.$/, '')}.` : '', year + '.', title, where, paperLink(p)].filter(Boolean).join(' ');
}

function paperAbstract(p) {
  if (!p.abstract) return '';
  let a = p.abstract.replace(/^abstract[:.\s]+/i, '');
  if (a.length > PAPER_LIMITS.abstractChars) a = `${a.slice(0, PAPER_LIMITS.abstractChars).replace(/\s+\S*$/, '')}...`;
  // Keep the abstract from being read as Sieve's own source tags.
  return a.replace(/[[(]([SQ]\d+)[\])]/gi, '$1');
}

// Lines for one paper, indented to sit under a numbered entry.
function paperLines(p, indent = '    ') {
  const lines = [`${indent}- Cite: ${paperCitation(p)}`];
  const abs = paperAbstract(p);
  if (abs) lines.push(`${indent}- Abstract: ${abs}`);
  return lines;
}

// The "## Papers" section added under an AI-written note.
function papersSection(papers) {
  const seen = new Set();
  const list = [];
  for (const p of papers.values()) {
    if (seen.has(p)) continue;
    seen.add(p);
    list.push(p);
  }
  if (!list.length) return '';
  const lines = ['', '', '## Papers', ''];
  list.forEach((p, i) => {
    lines.push(`${i + 1}. **${p.title.replace(/[[\]*_]/g, '')}**`);
    lines.push(...paperLines(p));
  });
  return lines.join('\n');
}

// What the Zotero button sends: every tab in the note, papers with their
// looked-up details and other pages as web pages.
function resultItems(pages, look) {
  const seen = new Set();
  const items = [];
  for (const pg of pages) {
    if (!pg || !pg.url || seen.has(pg.url)) continue;
    seen.add(pg.url);
    const paper = look && look.papers ? look.papers.get(pg.url) : null;
    items.push({
      url: pg.url,
      title: pg.title || '',
      byline: pg.byline || '',
      published: pg.published || '',
      siteName: pg.siteName || '',
      paper: paper || null
    });
  }
  return items;
}

function paperStatusNote(look) {
  if (!look) return '';
  if (look.failed) return ' Paper details were not available right now.';
  if (look.found) return ` Added details for ${plural(look.found, 'paper')}.`;
  return '';
}

/* =========================================================================
   Prompt builders
   ========================================================================= */

// Prompts are written for small local models (3B-8B): the material comes
// first, the task comes last, the format is spelled out as a template, and
// sources are cited with short tags ([S1], [Q1]) that Sieve turns into real
// [Tab Title](URL) links afterwards, so the model never has to copy a URL.

const BASE_SYSTEM = 'You are Sieve, a careful research assistant. Use only the material you are given. ' +
  'Never invent facts, numbers, quotes, dates, names or links. If something is not in the material, leave it out or write "Not stated."';

const TAG_RULE = 'Cite sources with their tag in square brackets, like [S1] or [Q2], right after the point they support. ' +
  'A tag counts as an inline link: Sieve converts every tag into a [Tab Title](URL) link. Never write URLs yourself.';

function sourceHeader(page) {
  const lines = [`TITLE: ${page.title || 'Untitled'}`, `URL: ${page.url}`];
  if (page.siteName) lines.push(`SITE: ${page.siteName}`);
  if (page.byline) lines.push(`AUTHOR: ${page.byline}`);
  if (page.published) lines.push(`PUBLISHED: ${page.published}`);
  if (page.description) lines.push(`DESCRIPTION: ${page.description}`);
  if (page.doi) lines.push(`DOI: ${page.doi}`);
  const c = page.citation;
  if (c && (c.title || c.authors?.length)) {
    lines.push(`CITATION METADATA: ${[c.authors?.join('; '), c.year, c.title, c.journal].filter(Boolean).join(' | ')}`);
  }
  return lines.join('\n');
}

function trayBlock(tray, ratio = 1) {
  if (!tray.length) return '';
  const lines = tray.map((item, i) => {
    const quote = clipText(item.text, ratio).replace(/\s*\n\s*/g, ' ');
    return `[Q${i + 1}] "${quote}" (saved from: ${item.title || 'Untitled page'})`;
  });
  return `\n\nSAVED QUOTES (exact words the user highlighted; treat them as important evidence):\n${lines.join('\n')}`;
}

function trayRefs(tray) {
  const refs = {};
  tray.forEach((item, i) => {
    refs[`Q${i + 1}`] = { title: item.title || domainOf(item.url) || 'Saved quote', url: item.url, quote: truncate(String(item.text || '').replace(/\s+/g, ' ').trim(), 160) };
  });
  return refs;
}

function linksBlock(page) {
  if (!page.links || !page.links.length) return '';
  return `\n\nLINKS ON THE PAGE:\n${page.links.slice(0, 30).map((l) => `- ${l.text}: ${l.href}`).join('\n')}`;
}

function cleanLinkText(title) {
  return truncate(String(title || 'source').replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim(), 70);
}

// Turns [S1], [S1, S2], [S1][S2] and (S1) into Markdown links using refs.
// Small models sometimes cite a source that does not exist ([S5] with four
// tabs). Those tags lead nowhere, so they are dropped. Unknown Q tags stay:
// "[Q3]" in page text is more often a quarter than a quote.
function dropUnknownSourceTags(md, refs) {
  if (!refs || !Object.keys(refs).length) return md;
  const known = (t) => refs[t.toUpperCase()] && refs[t.toUpperCase()].url;
  return String(md || '').replace(/([ \t]?)\[((?:[SQ]\d+)(?:[ \t]*[,;][ \t]*[SQ]\d+)*)\](?!\()/gi, (m, sp, inner) => {
    const tags = inner.split(/[ \t]*[,;][ \t]*/);
    const keep = tags.filter((t) => known(t) || /^Q/i.test(t));
    if (keep.length === tags.length) return m;
    return keep.length ? `${sp}[${keep.join(', ')}]` : '';
  });
}

// With numberOf, prose citations become numbered links ([1](URL)) that match
// a numbered Sources list, like the chips on screen. Tables keep titles.
function linkifyTags(md, refs, numberOf = null) {
  if (!refs || !Object.keys(refs).length) return md;
  md = dropUnknownSourceTags(md, refs);
  const numOf = (tag) => (numberOf ? numberOf(tag) : 0);
  const one = (tag, inTable = true) => {
    const r = refs[tag.toUpperCase()];
    if (!r || !r.url) return null;
    const n = inTable ? 0 : numOf(tag);
    return n ? `[${n}](${r.url})` : `[${cleanLinkText(r.title)}](${r.url})`;
  };
  const byNum = (tags) => (numberOf ? [...tags].sort((a, b) => (numOf(a) || 999) - (numOf(b) || 999)) : tags);
  // [S1][S2] reads as one group: merge into [S1, S2] so the links get a separator.
  let out = md;
  for (let i = 0; i < 8; i += 1) {
    const next = out.replace(/(\[[SQ]\d+(?:[ \t]*[,;][ \t]*[SQ]\d+)*)\][ \t]*\[(?=[SQ]\d+(?:[ \t]*[,;][ \t]*[SQ]\d+)*\](?!\())/gi, '$1, ');
    if (next === out) break;
    out = next;
  }
  // In prose a group of links sits in parentheses; table cells stay bare.
  out = out.split('\n').map((line) => {
    const inTable = /^\s*\|/.test(line);
    return line.replace(/(\(?)\[((?:[SQ]\d+)(?:[ \t]*[,;][ \t]*[SQ]\d+)*)\](?!\()(\)?)/gi, (m, open, inner, close) => {
      const tags = inner.split(/[ \t]*[,;][ \t]*/);
      const links = byNum(tags).map((t) => one(t, inTable)).filter(Boolean);
      const unknown = tags.filter((t) => !one(t));
      if (!links.length) return m;
      const rest = unknown.length ? ` [${unknown.join(', ')}]` : '';
      if (inTable) return `${open}${links.join(', ')}${rest}${close}`;
      // Already wrapped in parentheses by the model: don't add a second pair.
      if (open && close) return `(${links.join(', ')}${rest})`;
      return `${open}(${links.join(', ')})${rest}${close}`;
    });
  }).join('\n');
  out = out.split('\n').map((line) => line.replace(/\(([SQ]\d+)\)/gi, (m, tag) => {
    const link = one(tag, /^\s*\|/.test(line));
    return link ? `(${link})` : m;
  })).join('\n');
  return out;
}

// "Where Sources Agree" should only hold points two or more sources make.
// Small models also list one-source points there; move those to Key Facts.
function fixAgreements(md) {
  const lines = String(md || '').split('\n');
  const isHeading = (l) => /^\s*#{1,6}\s/.test(l);
  const agreeAt = lines.findIndex((l) => /^\s*#{1,6}\s+where sources agree\b/i.test(l));
  if (agreeAt < 0) return md;
  let agreeEnd = agreeAt + 1;
  while (agreeEnd < lines.length && !isHeading(lines[agreeEnd])) agreeEnd += 1;
  const tagsIn = (l) => new Set((l.match(/\b[SQ]\d+\b/gi) || []).map((t) => t.toUpperCase())).size;
  const keep = [];
  const moved = [];
  for (const l of lines.slice(agreeAt + 1, agreeEnd)) {
    if (/^\s*[-*+]\s+/.test(l) && tagsIn(l) < 2) moved.push(l.replace(/^\s*[*+]\s+/, '- ').trimEnd());
    else keep.push(l);
  }
  if (!moved.length) return md;
  if (!keep.some((l) => /^\s*[-*+]\s+/.test(l))) {
    const blanks = keep.filter((l) => !l.trim()).length;
    keep.length = 0;
    keep.push('- None found.');
    for (let i = 0; i < Math.max(1, blanks); i += 1) keep.push('');
  }
  const out = [...lines.slice(0, agreeAt + 1), ...keep, ...lines.slice(agreeEnd)];
  const factsAt = out.findIndex((l) => /^\s*#{1,6}\s+key facts\b/i.test(l));
  if (factsAt < 0) {
    // No Key Facts section: put them back so nothing is lost.
    return lines.join('\n');
  }
  out.splice(factsAt + 1, 0, ...moved);
  return out.join('\n');
}

// "(S1, S2)" or "(S1)" -> "[S1, S2]" so it becomes a link like any other tag.
// Only source tags: "(Q3)" in a page is more likely a quarter than a quote.
function normalizeTagGroups(md) {
  return String(md || '').replace(/\((\s*S\d+(?:\s*[,;]\s*S\d+)*\s*)\)/g, (m, inner) => `[${inner.trim()}]`);
}

// Small models often open with "Here is a summary:" or close with "Hope this
// helps". Drop those lines so the result reads like notes.
const CHATTER_START = /^(sure|certainly|of course|okay|ok|absolutely|great|here(?:'s| is| are)|below (?:is|are)|i (?:have|'ve) )/i;
const CHATTER_END = /^(i hope|hope this|let me know|feel free|if you (?:need|have|want)|happy to help|is there anything)/i;
function stripChatter(md) {
  const lines = String(md || '').split('\n');
  let start = 0;
  while (start < lines.length && start < 3) {
    const l = lines[start].trim();
    if (!l) { start += 1; continue; }
    if (/^(#|[-*+] |\d+[.)] |\||>)/.test(l)) break;
    if (CHATTER_START.test(l) || (/:$/.test(l) && l.length < 80)) { start += 1; continue; }
    break;
  }
  let end = lines.length;
  while (end > start) {
    const l = lines[end - 1].trim();
    if (!l || CHATTER_END.test(l)) { end -= 1; continue; }
    break;
  }
  return lines.slice(start, end).join('\n');
}

const SINGLE_TASKS = {
  synthesis: `TASK: Write a brief of the page above. Use exactly these sections, in this order:

## TL;DR
Two or three plain sentences.

## Key Points
- 4 to 8 bullets with the most important claims or findings. End each bullet with [S1].

## Evidence & Data
- Numbers, statistics, methods or examples from the page, copied exactly. Write "Not stated." if there are none.

## Open Questions
- 2 to 4 questions the page leaves open.

## Keywords
One line of comma-separated keywords.`,

  actions: `TASK: List only concrete things someone has to do. Use exactly these sections, in this order:

## Action Items
- [ ] One task per line. Add the owner and deadline in parentheses when the page states them.

## Deliverables & Requirements
- [ ] One required output, submission or condition per line.

## Dates & Deadlines
One line per date: the date in bold, in the same words the page uses (do not reformat it), then a colon and what happens on that date. Do not list today's date.

Write "None found." under any section that would be empty. Do not summarize the page. If the page reports research or news rather than things to do, write "None found." under Action Items. Do not turn findings into tasks.`,

  claims: `TASK: Build a table of the factual claims on the page.

## Claims
| Claim / Data | Source | Methodology / Context |
|---|---|---|
| (one claim or number per row) | [S1] | (how it was found: study, survey, dataset, expert view, or "Not stated") |

Write 5 to 15 rows. Keep every cell short and on one line. Never put a | character inside a cell.

## References Cited
1. Each academic or article reference the page itself cites: Authors (Year). Title. Venue. Use the LINKS list if it helps. Write "None found." if there are none.`
};

// Custom instructions (free for everyone) are added after the format's own template, so one
// tab and several tabs keep their sections and citation tags.
// The Source Matrix gets one pre-filled row per source: with a single example
// row, small models wrote only that one row.
function matrixRows(count) {
  if (!count) return '| [S1] | (one short phrase) | (one number or fact) |\nWrite one row per source.';
  const rows = [];
  for (let i = 1; i <= count; i += 1) rows.push(`| [S${i}] | (main point of S${i}, one short phrase) | (one number or fact from S${i}) |`);
  return `${rows.join('\n')}\nFill in all ${count} rows, one per source.`;
}

function taskText(mode, kind, sourceCount = 0) {
  const base = (kind === 'reduce' ? REDUCE_TASKS[mode] : SINGLE_TASKS[mode]).replace('{{MATRIX_ROWS}}', () => matrixRows(sourceCount));
  const custom = state.customPrompts && typeof state.customPrompts[mode] === 'string' ? state.customPrompts[mode].trim() : '';
  if (!custom) return base;
  return `${base}\n\nEXTRA INSTRUCTIONS FROM THE USER (follow them, but keep the sections and the [S1]/[Q1] tags above):\n${custom}`;
}

function buildSingleJob(mode, page, tray) {
  const refs = { ...trayRefs(tray) };
  if (page) refs.S1 = { title: page.title || domainOf(page.url), url: page.url };
  const quoteNote = tray.length ? '\nUse the SAVED QUOTES where they support a point and cite them with their [Q] tag.' : '';
  const makeUser = (ratio = 1) => {
    let body = '';
    if (page) {
      body += `SOURCE [S1]\n${sourceHeader(page)}\n\nPAGE TEXT${page.truncated ? ' (shortened)' : ''}:\n<<<\n${clipText(page.text, ratio)}\n>>>`;
      if (mode !== 'synthesis') body += linksBlock(page);
    } else {
      body += 'There is no page text. Work only from the saved quotes below.';
    }
    body += trayBlock(tray, ratio);
    body += `\n\nToday is ${todayISO()}.\n\n${taskText(mode, 'single')}${quoteNote}`;
    return body;
  };
  return { system: `${BASE_SYSTEM}\n${TAG_RULE}`, makeUser, refs };
}

const MAP_FOCUS = {
  synthesis: 'the main claim, every number, price, date and claimed figure (and whether it was measured, tested or only claimed), and what the page concludes',
  actions: 'every task, deliverable, requirement, date and deadline (copy them exactly, with owners if named)',
  claims: 'each factual claim or statistic, who makes it, and how it was found (study, survey, lab test, data source, sample size)'
};

function buildMapJob(mode, page) {
  const system = 'You write short research notes about ONE web page. Use only facts from the page. Copy numbers, names and dates exactly.';
  const makeUser = (ratio = 1) =>
    `${sourceHeader(page)}\n\nPAGE TEXT${page.truncated ? ' (shortened)' : ''}:\n<<<\n${clipText(page.text, ratio)}\n>>>\n\n` +
    `TASK: Write 5 to 10 bullet points about ${MAP_FOCUS[mode]}.\n` +
    'Rules:\n- Start every line with "- ".\n- Keep each bullet under 25 words.\n' +
    '- Cover the whole page, not only the top. Put facts with numbers, prices, dates, deadlines and sample sizes first, then general points.\n' +
    '- Each bullet is a full sentence that says what its number is about. Never write a number on its own.\n' +
    '- Leave out what the page does not say. Never write a bullet about missing information.\n' +
    '- No links, URLs or source tags.\n' +
    `- At most ${LIMITS.mapWords} words in total.\n- No introduction, no headings, no conclusion.\n` +
    '- If the page has nothing relevant, write only: No relevant content.';
  return { system, makeUser, temperature: 0.1, maxChars: OUTPUT_LIMITS.map };
}

// Small models often wrap notes in chatter; keep only the bullets.
function cleanNote(text) {
  let lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  lines = lines.map((l) => l.replace(/^(?:[*•·]|\d+[.)])\s+/, '- ').replace(/^(?:-\s+)+/, '- ')).filter((l) => !/^#{1,6}\s/.test(l));
  lines = dedupeLines(lines.join('\n')).split('\n');
  // Notes carry no links: the final pass adds the real ones from the tags.
  lines = lines.map((l) => l
    .replace(/\(?\[[^\]]*\]\([^)]*\)\)?/g, '')
    .replace(/\(?<?https?:\/\/[^\s)>]+>?\)?/g, '')
    .replace(/\[(?:[SQ]\d+(?:\s*[,;]\s*[SQ]\d+)*)\]/gi, '')
    .replace(/\s+([.,;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()).filter((l) => l && l !== '-');
  // Drop bullets about what a page lacks, echoed rules, and bare numbers.
  lines = lines.filter((l) => !/^- (?:no (?:specific|mention|information|details?|data|urls?|links?|source tags?|sample|comparison|date)|not (?:stated|mentioned|specified|provided)|the page does not|none\b)/i.test(l)
    && (!l.startsWith('- ') || l.slice(2).split(/\s+/).filter((w) => /[a-z]{2}/i.test(w)).length >= 2));
  const bullets = lines.filter((l) => l.startsWith('- '));
  if (bullets.length) lines = bullets;
  const words = lines.join('\n').split(/(?<=\S)\s+/);
  const max = Math.round(LIMITS.mapWords * 1.3);
  return words.length > max ? words.slice(0, max).join(' ') + ' …' : lines.join('\n');
}

const REDUCE_TASKS = {
  synthesis: `TASK: Compare the sources above. Use exactly these sections, in this order:

## Overview
Two or three plain sentences on what the sources are about together.

## Where Sources Agree
- One point per bullet that at least two sources make, followed by all their tags, like [S1][S3]. A point from only one source goes under Key Facts instead.

## Where Sources Conflict
Before writing this section, check every topic that has a number or date in more than one source: price, cost, weight, size, battery life, efficiency, savings, deadline, date, sample size, count. If two figures are about the same thing and differ, list them here, even when the difference is small. A claim and a measurement of the same thing count, such as a maker's lab figure versus a real-world average, or advertised versus measured battery life. Also list any change, such as a deadline that was moved or an estimate that went up. Different things that happen to have different numbers are not conflicts: two different dates, a part versus the total, or the sizes of two different studies.
- One disagreement per bullet: what one source says [S1] versus what another says [S2]. A source that leaves something out is not a disagreement. Write "No direct conflicts found." only if no figures differ.

## Key Facts
- One number, date or finding per bullet, copied exactly, followed by its tag.

## Source Matrix
| Source | Main point | Key evidence |
|---|---|---|
{{MATRIX_ROWS}}

## Open Questions
- 2 to 4 things none of the sources answer.`,

  actions: `TASK: Merge everything above into one checklist. Use exactly these sections, in this order:

## Action Items
- [ ] One task per line, followed by its tag, like [S2]. Add owner and deadline in parentheses when stated.

## Deliverables & Requirements
- [ ] One required output or condition per line, followed by its tag.

## Dates & Deadlines
One line per date, earliest first: the date in bold, in the same words the source uses (do not reformat it), then a colon, what happens, and its tag. If sources give different dates for the same thing, use the newest source and say the date was changed. Do not list today's date.

Merge duplicates. Write "None found." under any section that would be empty. Do not summarize. If the sources report research or news rather than things to do, write "None found." under Action Items. Do not turn findings into tasks.`,

  claims: `TASK: Merge everything above into one table.

| Claim / Data | Source | Methodology / Context |
|---|---|---|
| (one claim or number per row) | [S1] | (how it was found, or "Not stated") |

Write up to 25 rows and keep related claims next to each other. Keep every cell short and on one line. Never put a | character inside a cell. Output only the table.`
};

function buildReduceJob(mode, notes, tray) {
  const usable = notes.filter((n) => n.status === 'done');
  const refs = { ...trayRefs(tray) };
  usable.forEach((n, i) => { refs[`S${i + 1}`] = { title: n.title, url: n.url }; });
  const quoteNote = tray.length ? '\nUse the SAVED QUOTES as evidence and cite them with their [Q] tag.' : '';
  const makeUser = (ratio = 1) => {
    const blocks = usable.map((n, i) =>
      `[S${i + 1}] ${n.title}\nNOTES:\n${clipText(n.text, Math.max(ratio, 0.3))}`).join('\n\n');
    return `SOURCES:\n\n${blocks || '(no readable tabs)'}${trayBlock(tray, ratio)}\n\nToday is ${todayISO()}.\n\n${taskText(mode, 'reduce', usable.length)}${quoteNote}`;
  };
  return { system: `${BASE_SYSTEM}\n${TAG_RULE}`, makeUser, refs };
}

/* =========================================================================
   Providers (all fetch() streams run here, in the side panel)
   ========================================================================= */

function jobTemperature(job) {
  if (typeof job.retryTemperature === 'number') return job.retryTemperature;
  const base = Number(state.settings.temperature) || 0;
  return typeof job.temperature === 'number' ? Math.min(base, job.temperature) : base;
}

function pow2Ceil(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// Rough token count: English page text runs about 3.2 characters per token.
// REPLY_TOKENS is the room kept free for the answer.
const CHARS_PER_TOKEN = 3.2;
const REPLY_TOKENS = 1536;

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
}

// Shortens the page text of a job (evenly, through makeUser's ratio) until
// the prompt and the answer fit in maxTokens. shortened says if it had to.
function fitUserToTokens(job, maxTokens) {
  const room = Math.max(512, (maxTokens - REPLY_TOKENS - estimateTokens(job.system)) * 0.9);
  let ratio = 1;
  let user = job.makeUser(ratio);
  for (let i = 0; i < 6; i++) {
    const used = estimateTokens(user);
    if (used <= room) break;
    ratio = Math.max(0.03, ratio * (room / used) * 0.95);
    user = job.makeUser(ratio);
  }
  return { user, shortened: ratio < 1 };
}

// What to send Ollama: the prompt and num_ctx. Ollama's own default context
// is small and it drops whatever doesn't fit without saying so, so Sieve
// always sets num_ctx, sized to the prompt. Past the "Longest input" setting
// the page text is shortened evenly instead of being cut off at one end.
function ollamaRequestSize(job, maxCtx) {
  const user = job.makeUser(1);
  const est = estimateTokens(job.system + user) + REPLY_TOKENS;
  if (est <= maxCtx) return { user, numCtx: Math.min(maxCtx, Math.max(4096, pow2Ceil(est))), shortened: false };
  return { ...fitUserToTokens(job, maxCtx), numCtx: maxCtx };
}

// The context size a server names when a prompt is too long for it, or 0.
// llama.cpp sends n_ctx; vLLM, LM Studio and OpenAI put it in the message.
function contextLimitFromError(body) {
  const n = Number(body && body.n_ctx);
  if (n > 0) return n;
  const m = String((body && body.message) || '').match(/(?:context(?: length| size| window)?|n_ctx)\D{0,40}?(\d{3,7})\s*tokens?/i);
  return m ? Number(m[1]) : 0;
}

function isContextError(status, message) {
  return (status === 400 || status === 413 || status === 500) &&
    /context|n_ctx|too long|too many tokens|exceeds/i.test(String(message || ''));
}

function friendlyNetworkError(err, provider, base) {
  if (isAbortError(err)) return err;
  const msg = String(err && err.message || err);
  if (err instanceof TypeError && /fetch/i.test(msg)) {
    if (provider === 'ollama') {
      const offline = new Error(`Ollama isn't running at ${base}.`);
      offline.code = 'OLLAMA_OFFLINE';
      return offline;
    }
    return new Error(`Could not reach ${base}. Check the server address in Settings and that the server is running.`);
  }
  return err;
}

async function readErrorBody(res) {
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      return (j.error && (j.error.message || j.error)) || j.message || text;
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}

// Like readErrorBody, but keeps the error object too (for n_ctx).
async function readErrorInfo(res) {
  let text = '';
  try { text = await res.text(); } catch { return { message: '' }; }
  try {
    const j = JSON.parse(text);
    const e = j && typeof j.error === 'object' && j.error ? j.error : {};
    return { ...e, message: e.message || (typeof j.error === 'string' ? j.error : '') || j.message || text };
  } catch {
    return { message: text };
  }
}

async function streamOllama(job, onDelta, signal) {
  const s = state.settings;
  const base = normalizeBase(s.ollamaUrl) || DEFAULT_SETTINGS.ollamaUrl;
  if (!s.ollamaModel) throw new Error('No Ollama model is chosen. Open Settings and press REFRESH LIST.');
  const maxCtx = Math.max(2048, Number(s.ollamaNumCtx) || DEFAULT_SETTINGS.ollamaNumCtx);
  const { user, numCtx, shortened } = ollamaRequestSize(job, maxCtx);
  if (shortened) state.runShortened = true;
  // think: false turns off the long "thinking" step of models like qwen3,
  // which made one brief take 10+ minutes. If an Ollama build refuses the
  // option, ask again without it.
  const send = (think) => fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: s.ollamaModel,
      stream: true,
      ...(think === false ? { think: false } : {}),
      messages: [
        { role: 'system', content: job.system },
        { role: 'user', content: user }
      ],
      options: { temperature: jobTemperature(job), num_ctx: numCtx }
    }),
    signal
  });
  let res;
  let detail = '';
  try {
    res = await send(false);
    if (res.status === 400) {
      detail = await readErrorBody(res);
      if (/think/i.test(String(detail))) { res = await send(); detail = ''; }
    }
  } catch (err) {
    throw friendlyNetworkError(err, 'ollama', base);
  }
  if (!res.ok) {
    if (!detail) detail = await readErrorBody(res);
    if (res.status === 403) throw new Error('Ollama blocked the request. Reload Sieve on the chrome://extensions page, then try again.');
    if (res.status === 404) throw new Error(`The model "${s.ollamaModel}" isn't installed in Ollama. Install it with: ollama pull ${s.ollamaModel}`);
    throw new Error(`Ollama error ${res.status}: ${detail || res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { return false; }
    if (obj.error) throw new Error(`Ollama: ${obj.error}`);
    if (obj.message && obj.message.content) onDelta(obj.message.content);
    return obj.done === true;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (handleLine(line)) { reader.cancel().catch(() => {}); return; }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer);
}

function chatCompletionsUrl(base) {
  const b = normalizeBase(base);
  return /\/chat\/completions$/i.test(b) ? b : `${b}/chat/completions`;
}

function serverHeaders(s, json = true) {
  const headers = json ? { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' } : { Accept: 'application/json' };
  // No key, no header: llama.cpp, LM Studio and vLLM need none by default.
  if (s.openaiApiKey) headers.Authorization = `Bearer ${s.openaiApiKey}`;
  if (/openrouter\.ai/i.test(s.openaiBaseUrl || '')) headers['X-Title'] = 'Sieve';
  return headers;
}

function contextHelp(ctx) {
  return `The pages are too long for the model as your server runs it${ctx ? ` (${ctx} tokens)` : ''}. ` +
    'Give it a bigger context (llama.cpp: start llama-server with -c 16384; LM Studio: raise Context Length when you load the model), or tick fewer tabs.';
}

async function streamOpenAI(job, onDelta, signal) {
  const s = state.settings;
  const base = normalizeBase(s.openaiBaseUrl);
  if (!base) throw new Error('Add your server address in Settings first.');
  if (!s.openaiModel) throw new Error('Add a model name for your server in Settings first.');
  const send = (user) => fetch(chatCompletionsUrl(base), {
    method: 'POST',
    headers: serverHeaders(s),
    body: JSON.stringify({
      model: s.openaiModel,
      stream: true,
      temperature: jobTemperature(job),
      messages: [
        { role: 'system', content: job.system },
        { role: 'user', content: user }
      ]
    }),
    signal
  });
  let res;
  let info = null;
  try {
    res = await send(job.makeUser(1));
    // Too long for the server's context: shorten the page text to fit the
    // size the server named, and ask once more.
    if (!res.ok) {
      info = await readErrorInfo(res);
      const ctx = isContextError(res.status, info.message) ? contextLimitFromError(info) : 0;
      if (ctx > REPLY_TOKENS + 512) {
        const fit = fitUserToTokens(job, ctx);
        if (fit.shortened) {
          res = await send(fit.user);
          info = res.ok ? null : await readErrorInfo(res);
          if (res.ok) state.runShortened = true;
        }
      }
    }
  } catch (err) {
    throw friendlyNetworkError(err, 'openai', base);
  }
  if (!res.ok) {
    const detail = (info && info.message) || '';
    if (res.status === 401 || res.status === 403) throw new Error(`Your server did not accept the API key. ${detail}`.trim());
    if (res.status === 404) throw new Error(`Your server answered "not found" (404). Check that the server address ends in /v1 and that the model name is spelled right. ${String(detail || '').slice(0, 200)}`.trim());
    if (isContextError(res.status, detail)) throw new Error(contextHelp(contextLimitFromError(info)));
    throw new Error(`Your server returned an error (${res.status}): ${detail || res.statusText}`);
  }
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
    if (data.error) throw new Error(data.error.message || String(data.error));
    if (text) onDelta(text);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return false;
    const payload = trimmed.slice(5).trim();
    if (!payload) return false;
    if (payload === '[DONE]') return true;
    let obj;
    try { obj = JSON.parse(payload); } catch { return false; }
    if (obj.error) {
      const message = obj.error.message || String(obj.error);
      throw new Error(isContextError(400, message) ? contextHelp(contextLimitFromError(obj.error)) : message);
    }
    const choice = obj.choices && obj.choices[0];
    const delta = choice ? (choice.delta?.content ?? choice.text ?? '') : '';
    if (delta) onDelta(delta);
    return false;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (handleLine(line)) { reader.cancel().catch(() => {}); return; }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer);
}

// Chrome built-in AI: the current global is `LanguageModel`; older Chrome
// builds exposed `window.ai.languageModel`. Both are supported.
function getBuiltinApi() {
  if (typeof globalThis.LanguageModel !== 'undefined') return { kind: 'modern', api: globalThis.LanguageModel };
  if (globalThis.ai && globalThis.ai.languageModel) return { kind: 'legacy', api: globalThis.ai.languageModel };
  return null;
}

const BUILTIN_LANG_OPTIONS = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }]
};

async function builtinAvailability() {
  const found = getBuiltinApi();
  if (!found) return 'unsupported';
  try {
    if (found.kind === 'modern') {
      try {
        return await found.api.availability(BUILTIN_LANG_OPTIONS);
      } catch {
        return await found.api.availability();
      }
    }
    const caps = await found.api.capabilities();
    return { readily: 'available', 'after-download': 'downloadable', no: 'unavailable' }[caps.available] || 'unavailable';
  } catch (err) {
    console.warn('[Sieve] Built-in availability check failed:', err);
    return 'unavailable';
  }
}

async function createBuiltinSession(system, signal, onProgress, temperatureOverride) {
  const found = getBuiltinApi();
  if (!found) throw new Error("Chrome's built-in AI is not available in this browser. It needs Chrome 138 or newer on a supported device.");
  const temperature = Math.min(2, Math.max(0, typeof temperatureOverride === 'number' ? temperatureOverride : (Number(state.settings.temperature) || 0)));
  if (found.kind === 'modern') {
    const options = {
      initialPrompts: [{ role: 'system', content: system }],
      ...BUILTIN_LANG_OPTIONS,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => onProgress && onProgress(e.loaded));
      }
    };
    if (signal) options.signal = signal;
    try {
      if (typeof found.api.params === 'function') {
        const p = await found.api.params();
        if (p && p.defaultTopK) {
          options.topK = p.defaultTopK;
          options.temperature = Math.min(temperature, p.maxTemperature ?? 2);
        }
      }
    } catch {
      // Sampling parameters are optional; defaults are used.
    }
    try {
      return { session: await found.api.create(options), kind: 'modern' };
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err && err.name === 'NotAllowedError') {
        throw new Error('Chrome needs you to start the model download. Open Settings, press DOWNLOAD MODEL, then try again.');
      }
      const minimal = { initialPrompts: options.initialPrompts };
      if (signal) minimal.signal = signal;
      return { session: await found.api.create(minimal), kind: 'modern' };
    }
  }
  const legacyOptions = { systemPrompt: system };
  try {
    const caps = await found.api.capabilities();
    if (caps && caps.defaultTopK) {
      legacyOptions.topK = caps.defaultTopK;
      legacyOptions.temperature = temperature;
    }
  } catch {
    // Sampling parameters are optional.
  }
  return { session: await found.api.create(legacyOptions), kind: 'legacy' };
}

async function fitPromptToBuiltin(session, job) {
  const quota = session.inputQuota ?? session.maxTokens;
  const measure = typeof session.measureInputUsage === 'function'
    ? session.measureInputUsage.bind(session)
    : (typeof session.countPromptTokens === 'function' ? session.countPromptTokens.bind(session) : null);
  const used = session.inputUsage ?? (quota && session.tokensLeft != null ? quota - session.tokensLeft : 0);
  if (!quota || !measure) {
    const user = job.makeUser(1);
    return user.length > LIMITS.legacyBuiltinChars ? job.makeUser(LIMITS.legacyBuiltinChars / user.length) : user;
  }
  const budget = Math.max(256, (quota - (used || 0)) * 0.85);
  let ratio = 1;
  let user = job.makeUser(ratio);
  for (let i = 0; i < 5; i++) {
    let usage;
    try { usage = await measure(user); } catch { break; }
    if (usage <= budget) break;
    ratio = Math.max(0.05, ratio * (budget / usage) * 0.95);
    user = job.makeUser(ratio);
  }
  return user;
}

async function streamBuiltin(job, onDelta, signal) {
  const avail = await builtinAvailability();
  if (avail === 'unsupported') throw new Error('Chrome Built-in AI is not available in this browser. Use Chrome 138+ on a supported device, or pick another provider.');
  if (avail === 'unavailable') throw new Error('Chrome Built-in AI is unavailable on this device (hardware, disk space or policy). Pick another provider in Settings.');
  const { session, kind } = await createBuiltinSession(job.system, signal, (loaded) => {
    setStatus(`Downloading Chrome's AI model... ${Math.round((loaded || 0) * 100)}%`, 'busy');
  }, jobTemperature(job));
  const onAbort = () => { try { session.destroy(); } catch { /* already gone */ } };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const user = await fitPromptToBuiltin(session, job);
    throwIfAborted(signal);
    const stream = kind === 'modern' ? session.promptStreaming(user, { signal }) : session.promptStreaming(user);
    let acc = '';
    for await (const chunk of stream) {
      throwIfAborted(signal);
      const piece = String(chunk);
      // Some older builds streamed the cumulative text instead of deltas.
      if (kind === 'legacy' && acc && piece.length > acc.length && piece.startsWith(acc)) {
        onDelta(piece.slice(acc.length));
        acc = piece;
      } else {
        onDelta(piece);
        acc += piece;
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { session.destroy(); } catch { /* already gone */ }
  }
}

// Clean-up applied once the final answer has streamed in.
function cleanResult(md, mode, multi) {
  let out = dedupeLines(normalizeTagGroups(stripChatter(md)));
  if (multi && mode === 'synthesis') out = fixAgreements(out);
  return out;
}

function withFormattingRule(job) {
  return {
    system: `${job.system}\n\n${NO_FLUFF_RULE}`,
    makeUser: (ratio = 1) => `${job.makeUser(ratio)}\n\nFORMATTING RULE: ${NO_FLUFF_RULE}`,
    temperature: job.temperature,
    retryTemperature: job.retryTemperature,
    maxChars: job.maxChars || OUTPUT_LIMITS.final
  };
}

// One streamed answer with the runaway guard. Resolves to { capped, verdict }:
// verdict is 'loop' or 'long' when Sieve stopped the model (the text up to
// that point was delivered), '' otherwise.
async function streamOnce(job, run, onDelta, signal) {
  const inner = new AbortController();
  const onOuter = () => inner.abort();
  if (signal) {
    if (signal.aborted) inner.abort();
    else signal.addEventListener('abort', onOuter, { once: true });
  }
  let total = 0;
  let verdict = '';
  const watch = makeRunawayGuard(job.maxChars);
  const guarded = (delta) => {
    if (verdict) return;
    const room = job.maxChars - total;
    verdict = watch(delta);
    if (verdict) {
      if (room > 0) onDelta(delta.slice(0, room));
      inner.abort();
      return;
    }
    total += delta.length;
    onDelta(delta);
  };
  try {
    await run(job, guarded, inner.signal);
  } catch (err) {
    if (verdict && !(signal && signal.aborted)) return { capped: true, verdict };
    // Tag provider failures so the panel can offer a way to fix the settings.
    if (err && typeof err === 'object' && !isAbortError(err)) err.fromProvider = true;
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onOuter);
  }
  return { capped: !!verdict, verdict };
}

// Streams an answer. If the model starts repeating itself and onRestart is
// given, Sieve throws that text away (onRestart clears it) and asks once
// more at a higher temperature, which usually gets a small model out of the
// loop. Resolves to { capped, verdict, retried }.
async function streamCompletion(rawJob, onDelta, signal, onRestart) {
  const run = { builtin: streamBuiltin, openai: streamOpenAI }[state.settings.provider] || streamOllama;
  const first = await streamOnce(withFormattingRule(rawJob), run, onDelta, signal);
  if (first.verdict !== 'loop' || !onRestart) return { ...first, retried: false };
  onRestart();
  const second = await streamOnce(withFormattingRule({ ...rawJob, retryTemperature: 0.7 }), run, onDelta, signal);
  return { ...second, retried: true };
}

async function completeToString(job, signal) {
  let out = '';
  await streamCompletion(job, (d) => { out += d; }, signal, () => { out = ''; });
  return out.trim();
}

/* =========================================================================
   Running Sieve
   ========================================================================= */

// The name of the tab group that holds every one of these tabs, or ''.
function sharedGroupTitle(urls) {
  if (urls.length < 2 || !state.tabGroups) return '';
  const ids = new Set(urls.map((u) => {
    const t = state.tabs.find((x) => tabUrl(x) === u);
    return t && t.groupId != null && t.groupId !== -1 ? t.groupId : -1;
  }));
  if (ids.size !== 1 || ids.has(-1)) return '';
  const g = state.tabGroups.get([...ids][0]);
  return g && g.title ? g.title.trim() : '';
}

function resultMeta(mode, tabsInfo, tray) {
  const date = todayISO();
  const label = MODES[mode].label;
  const urls = tabsInfo.map((t) => t.url).filter(Boolean);
  const trayUrls = tray.map((t) => t.url).filter((u) => u && !urls.includes(u));
  const allSources = [...urls, ...new Set(trayUrls)];
  if (tabsInfo.length === 1) {
    const t = tabsInfo[0];
    const suffix = { synthesis: '', actions: '-actions', claims: '-claims', dump: '-dump' }[mode];
    const base = slugify(t.title) || slugFromUrl(t.url) || 'sieve-note';
    const title = mode === 'synthesis' ? (t.title || 'Untitled page') : `${label}: ${t.title || 'Untitled page'}`;
    return { title, source: t.url, sources: allSources.length > 1 ? allSources : [], date, mode, slug: `${base}${suffix}` };
  }
  const n = tabsInfo.length;
  const group = sharedGroupTitle(urls);
  if (group) {
    return { title: `${group} (${label}, ${date})`, source: `${n} tabs`, sources: allSources, date, mode, slug: `${slugify(group)}-${slugify(label)}-${date}` };
  }
  const title = n ? `${label} (${n} sources, ${date})` : `${label} (highlights, ${date})`;
  return {
    title,
    source: n ? `${n} tabs` : `${tray.length} highlights`,
    sources: allSources,
    date,
    mode,
    slug: `${slugify(label)}-${date}`
  };
}

function markHowItWorksDone() {
  state.howItWorksDone = true;
  storageSet({ howItWorksDone: true }).catch(() => {});
}

function renderOutput() {
  const md = state.result.markdown;
  // "How it works" is for a first visit only: it goes away once there has been
  // a result or a closed session, or when the user presses GOT IT.
  if (!state.howItWorksDone && (md.trim() || state.sessions.length)) markHowItWorksDone();
  els.emptyState.hidden = state.howItWorksDone || Boolean(md.trim()) || Boolean(state.error) || Boolean(state.notice) || state.running;
  els.output.classList.toggle('is-blank', els.emptyState.hidden && (!md.trim() || state.running) && !state.error && !state.notice);
  els.errorWrap.hidden = !state.error;
  els.errorBox.textContent = state.error;
  els.errorAction.hidden = state.errorAction !== 'settings';
  renderNotice();
  // A note shows only once it is finished (see runSieve).
  renderResultBody(state.running ? '' : md, state.result.refs);
  updateExportButtons();
  // While a note is showing, the dock stops floating so it doesn't cover the note's end.
  els.app?.classList.toggle('has-output', Boolean(md.trim()) && !state.running);
}

// Citation tags become small numbered chips on screen (tables get the full
// title, since a bare number means little in a Source column). A numbered
// source list sits under the result. Exports get [Title](URL) links instead.
function renderResultBody(md, refs) {
  els.sourcesList.textContent = '';
  els.sourcesList.hidden = true;
  if (!md) { els.markdown.innerHTML = ''; return; }
  if (!refs || !Object.keys(refs).length) { els.markdown.innerHTML = renderMarkdown(addArchiveLinks(md, state.result.archived)); return; }
  const order = [];
  const numberOf = (tag) => {
    const key = tag.toUpperCase();
    if (!refs[key] || !refs[key].url) return 0;
    let i = order.indexOf(key);
    if (i === -1) { order.push(key); i = order.length - 1; }
    return i + 1;
  };
  const chip = (tag) => { const n = numberOf(tag); return n ? `\u0002${n}\u0002` : null; };
  const lines = dropUnknownSourceTags(stripChatter(md), refs).split('\n').map((line) => {
    if (/^\s*\|/.test(line)) return linkifyTags(line, refs);
    // [S2][S3] reads as one group, so its chips can be put in number order.
    let out = line;
    for (let i = 0; i < 8; i += 1) {
      const next = out.replace(/(\[[SQ]\d+(?:\s*[,;]\s*[SQ]\d+)*)\]\s*\[(?=[SQ]\d+(?:\s*[,;]\s*[SQ]\d+)*\](?!\())/gi, '$1, ');
      if (next === out) break;
      out = next;
    }
    out = out.replace(/\[((?:[SQ]\d+)(?:\s*[,;]\s*[SQ]\d+)*)\](?!\()/gi, (m, inner) => {
      const tags = inner.split(/\s*[,;]\s*/);
      const known = tags.filter((t) => numberOf(t));
      if (!known.length) return m;
      // A tag with no source (like [Q1] with no saved quotes) stays as text.
      const unknown = tags.filter((t) => !numberOf(t));
      const chips = known.map(numberOf).sort((a, b) => a - b).map((n) => `\u0002${n}\u0002`).join('');
      return unknown.length ? `${chips} [${unknown.join(', ')}]` : chips;
    });
    out = out.replace(/\(([SQ]\d+)\)/gi, (m, tag) => chip(tag) || m);
    return out;
  });
  let html = renderMarkdown(lines.join('\n'));
  // Keep chips and the punctuation after them on one line, so a full stop
  // never wraps onto a line of its own.
  html = html.replace(/([^\s<>]+ ?)?((?:\u0002\d+\u0002 ?)+)([.,;:!?)]*)/g, (m, word, chips, punct) => `<span class="cite-run">${word || ''}${chips.trim()}${punct}</span>`);
  html = html.replace(/\u0002(\d+)\u0002/g, (m, n) => {
    const r = refs[order[Number(n) - 1]];
    const href = r && safeHref(r.url);
    if (!href) return '';
    return `<a class="cite" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(r.title || r.url)}">${n}</a>`;
  });
  els.markdown.innerHTML = html;
  if (!order.length || state.running) return;
  for (let i = 0; i < order.length; i += 1) {
    const r = refs[order[i]];
    const li = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'src-num';
    num.textContent = String(i + 1);
    const a = document.createElement('a');
    a.href = safeHref(r.url) || '#';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = r.title || r.url;
    a.title = r.url;
    const cell = document.createElement('span');
    cell.className = 'src-cell';
    if (order[i].startsWith('Q')) {
      const kind = document.createElement('span');
      kind.className = 'src-kind';
      kind.textContent = 'Your quote from';
      cell.append(kind);
    }
    cell.append(a);
    const copy = state.result.archived && state.result.archived[r.url];
    if (copy && safeHref(copy)) {
      const arch = document.createElement('a');
      arch.className = 'src-archived';
      arch.href = copy;
      arch.target = '_blank';
      arch.rel = 'noopener noreferrer';
      arch.textContent = 'archived';
      arch.title = copy;
      cell.append(arch);
    }
    li.append(num, cell);
    els.sourcesList.appendChild(li);
  }
  els.sourcesList.hidden = false;
}

// Exports and saved sessions get [Title](URL) links in the text plus a short
// Sources list, so quote sources ("Your quote from ...") are not lost.
// Citations are numbered in the order they first appear in the text (as on
// screen), and the Sources list uses the same numbers. Sources cited only in a
// table, or not at all, follow at the end of the list.
function exportBody(result = state.result) {
  if (!result.refs) return addArchiveLinks(result.markdown.trim(), result.archived);
  const md = stripChatter(result.markdown.trim());
  const refs = result.refs;
  const known = (k) => refs[k] && refs[k].url;
  const order = [];
  const numberOf = (tag) => {
    const key = tag.toUpperCase();
    if (!known(key)) return 0;
    if (!order.includes(key)) order.push(key);
    return order.indexOf(key) + 1;
  };
  for (const line of dropUnknownSourceTags(md, refs).split('\n')) {
    if (/^\s*\|/.test(line)) continue;
    for (const m of line.matchAll(/\[((?:[SQ]\d+)(?:\s*[,;]\s*[SQ]\d+)*)\](?!\()|\(([SQ]\d+)\)/gi)) {
      (m[1] || m[2]).split(/\s*[,;]\s*/).forEach(numberOf);
    }
  }
  const body = linkifyTags(md, refs, numberOf).trim();
  return addArchiveLinks(`${body}${sourcesSection(refs, order)}`, result.archived);
}

function sourcesSection(refs, order = []) {
  const byNumber = (a, b) => (a[0] === b[0] ? Number(a.slice(1)) - Number(b.slice(1)) : (a[0] === 'S' ? -1 : 1));
  const keys = Object.keys(refs).filter((k) => refs[k] && refs[k].url);
  const list = [...order.filter((k) => keys.includes(k)), ...keys.filter((k) => !order.includes(k)).sort(byNumber)];
  if (!list.length) return '';
  const lines = list.map((k, i) => {
    const r = refs[k];
    const link = `[${cleanLinkText(r.title)}](${r.url})`;
    if (k[0] !== 'Q') return `${i + 1}. ${link}`;
    const said = r.quote ? `: "${r.quote.replace(/"/g, "'")}"` : '';
    return `${i + 1}. Your quote from ${link}${said}`;
  });
  return `\n\n## Sources\n\n${lines.join('\n')}`;
}

function renderNotice() {
  const n = state.notice;
  els.noticeBox.hidden = !n;
  if (!n) return;
  els.noticeText.innerHTML = n.lines.map((l) => renderInline(l)).join('<br>');
  els.noticeAction.hidden = !n.actionLabel;
  els.noticeAction.textContent = n.actionLabel || '';
}

function showOllamaOfflineNotice() {
  state.notice = {
    lines: [
      "Ollama isn't running on this computer.",
      'Open the Ollama app if you have it (or run `ollama serve`). If not, it is a free download from ollama.com. Links & Quotes Only works without AI.'
    ],
    actionLabel: 'Switch to links & quotes only',
    action: 'use-dump'
  };
  state.connection = 'offline';
  renderConnection();
}

function renderNotes() {
  // Hidden while a run is going (the status line says how far it is); after
  // it, folded under the note for anyone who wants the per-tab detail.
  els.notesPanel.hidden = state.notes.length === 0 || state.running;
  els.notesCount.textContent = String(state.notes.length);
  els.notesList.textContent = '';
  for (const note of state.notes) {
    const li = document.createElement('li');
    li.className = `note-item ${note.status}`;
    const head = document.createElement('div');
    head.className = 'note-head';
    const idx = document.createElement('span');
    idx.textContent = String(note.index).padStart(2, '0');
    const title = document.createElement('span');
    title.className = 'note-title';
    title.textContent = note.title;
    title.title = note.url;
    const st = document.createElement('span');
    st.className = 'note-state';
    st.textContent = { pending: 'Waiting', working: 'Reading', done: `${wordCount(note.text)} words`, skipped: 'Skipped', limited: 'Title only' }[note.status];
    head.append(idx, title, st);
    li.appendChild(head);
    if (note.text) {
      const body = document.createElement('div');
      body.className = 'note-body';
      body.textContent = note.text;
      li.appendChild(body);
    }
    els.notesList.appendChild(li);
  }
}

async function runSieve() {
  if (state.running) return;
  state.lastRunOk = false;
  const plan = planRun();
  const { mode, tabs } = plan;
  const tray = state.tray.slice();
  if (!tabs.length && !tray.length) {
    setStatus('Tick at least one tab, or save a quote first.');
    return;
  }
  // Ask Chrome for access in the same click, before anything is awaited.
  const wanted = [];
  // Links & Quotes Only never asks: it stays instant and lists what it can.
  if (tabs.length > 1 && mode !== 'dump') wanted.push(ALL_SITES);
  if (mode !== 'dump' && state.settings.provider === 'openai') wanted.push(originPattern(state.settings.openaiBaseUrl));
  if (mode !== 'dump' && state.settings.provider === 'ollama') {
    const o = customOllamaOrigin();
    if (o) wanted.push(o);
  }
  const needsAsk = wanted.some((o) => o && !isOriginCovered(o));
  if (needsAsk) setStatus(tabs.length > 1 ? 'Chrome will ask to let Sieve read the tabs you ticked.' : 'Chrome will ask to let Sieve reach your AI server.');
  const permission = requestOrigins(wanted);

  const controller = new AbortController();
  const { signal } = controller;
  state.tabStatus.clear();
  state.runShortened = false;
  state.asleepAtRun = new Set(state.tabs.filter((t) => t.discarded).map((t) => t.id));
  renderTabs();
  // A long list folds to a summary so the note is in view. One click reopens it.
  if (state.tabs.length > 8 && !state.listFolded) setListFolded(true, { save: false });
  state.error = '';
  state.errorAction = null;
  state.notice = null;
  state.notes = [];
  state.result = { markdown: '', meta: null, refs: null, tabUrls: tabs.map(tabUrl) };
  renderNotes();
  setRunStep(1, tabs.length > 1 ? tabs.length + 1 : 1);
  setRunning(true, controller);
  renderOutput();
  // The result appears under the controls; bring progress into view.
  els.statusBlock.scrollIntoView({ block: 'start' });

  try {
    const granted = await permission;
    if (needsAsk) await refreshGrantedOrigins();
    if (!granted && tabs.length > 1 && mode !== 'dump') {
      setStatus('Sieve needs permission to read more than one tab. Nothing was read.', 'error');
      return;
    }
    if (mode === 'dump') {
      setStatus('Formatting links and quotes...', 'busy');
      const dump = await buildCleanDump(tabs, tray, signal);
      state.result = { markdown: dump.markdown, meta: dump.meta, refs: null, tabUrls: tabs.map(tabUrl), items: dump.items };
      const lines = [];
      if (dump.noAccess) {
        lines.push(`Every link is listed, but author, date and summary are missing for ${plural(dump.noAccess, 'tab')}: Chrome hasn't given Sieve access to read ${dump.noAccess === 1 ? 'that site' : 'those sites'}.`);
      }
      if (dump.asleep) lines.push(`${plural(dump.asleep, 'tab')} ${dump.asleep === 1 ? 'was' : 'were'} asleep, so only ${dump.asleep === 1 ? 'its title is' : 'their titles are'} listed.`);
      if (lines.length) {
        state.notice = dump.noAccess ? { lines, actionLabel: 'Allow reading tabs', action: 'grant-all' } : { lines };
      }
      const skipped = dump.noAccess + dump.asleep;
      setStatus(`Done: ${plural(tabs.length, 'tab')}${tray.length ? ` and ${plural(tray.length, 'quote')}` : ''}.${skipped ? ` Page details skipped for ${skipped}.` : ''}${paperStatusNote(dump.look)}`, 'ok');
      state.lastRunOk = true;
      return;
    }

    let job;
    let paperSeeds = [];
    if (tabs.length <= 1) {
      let page = null;
      if (tabs.length === 1) {
        const tab = tabs[0];
        setStatus(`Reading ${truncate(tab.title || tabUrl(tab), 48)}...`, 'busy');
        try {
          page = await extractFromTab(tab, LIMITS.singleTabChars, mode !== 'synthesis', signal);
        } catch (err) {
          if (isAbortError(err)) throw err;
          setTabStatus(tab.id, 'limited', err.message);
          if (err.code === 'NO_ACCESS') {
            showAccessNotice();
            setStatus('Waiting for permission to read this tab.', '');
            return;
          }
          if (!tray.length) throw err;
          page = null;
        }
        if (page && page.thin) {
          setTabStatus(tab.id, 'limited', 'Almost no readable text on this page.');
          if (!tray.length) throw new Error('This page has almost no text Sieve can read. It may be an app, a PDF, or behind a login.');
          page = null;
        }
      }
      if (tabs.length === 1) {
        paperSeeds = [page
          ? { url: page.url, title: page.title || tabs[0].title, doi: page.doi, byline: page.byline, published: page.published, siteName: page.siteName }
          : { url: tabUrl(tabs[0]), title: tabs[0].title, doi: '' }];
      }
      job = buildSingleJob(mode, page, tray);
      state.result.meta = resultMeta(mode, page ? [{ title: page.title || tabs[0].title, url: page.url }] : [], tray);
      setStatus('Writing the note...', 'busy');
    } else {
      // Pass 1 (map): one small, focused call per tab, strictly sequential.
      state.notes = tabs.map((t, i) => ({ index: i + 1, tabId: t.id, title: t.title || tabUrl(t), url: tabUrl(t), text: '', status: 'pending' }));
      renderNotes();
      // The notes stay folded while they come in; the status line says how
      // far along the run is, and anyone curious can open them.
      els.notesPanel.open = false;
      const total = tabs.length;
      let i = 0;
      for (const tab of tabs) {
        throwIfAborted(signal);
        const note = state.notes[i];
        i += 1;
        note.status = 'working';
        renderNotes();
        setStatus(`Reading tab ${i} of ${total}: ${truncate(note.title, 40)}...`, 'busy');
        setRunStep(i, total + 1);
        setProgress((i - 1) / (total + 1));
        let page;
        try {
          page = await extractFromTab(tab, LIMITS.mapTabChars, false, signal);
          if (page.thin) throw sieveError('THIN', 'Almost no readable text on this page.');
        } catch (err) {
          if (isAbortError(err)) throw err;
          note.status = 'limited';
          note.text = `${TITLE_ONLY} ${err.message}`;
          setTabStatus(tab.id, 'limited', err.message);
          renderNotes();
          continue;
        }
        note.title = page.title || note.title;
        note.url = page.url || note.url;
        note.doi = page.doi || '';
        note.page = { byline: page.byline || '', published: page.published || '', siteName: page.siteName || '' };
        try {
          note.text = cleanNote(await completeToString(buildMapJob(mode, page), signal));
        } catch (err) {
          if (isAbortError(err) || (err && err.code === 'OLLAMA_OFFLINE')) throw err;
          note.status = 'skipped';
          note.text = `The AI model failed on this tab: ${err && err.message ? err.message : err}`;
          renderNotes();
          continue;
        }
        note.status = note.text && !/^no relevant content\.?$/i.test(note.text) ? 'done' : 'skipped';
        if (!note.text) note.text = 'The AI model returned nothing for this tab.';
        renderNotes();
      }
      paperSeeds = state.notes.map((n) => ({ url: n.url, title: n.title, doi: n.doi || '', ...(n.page || {}) }));
      const usable = state.notes.filter((n) => n.status === 'done');
      if (!usable.length && !tray.length) {
        state.result.markdown = `None of the ticked tabs could be read.${titleOnlyLines(state.notes)}`;
        state.result.meta = resultMeta(mode, state.notes.map((n) => ({ title: n.title, url: n.url })), tray);
        // A PDF can't be read, but its paper can still be looked up.
        const look = state.settings.paperLookup ? await lookupPapers(paperSeeds, signal) : null;
        if (look && look.papers.size) state.result.markdown += papersSection(look.papers);
        state.result.items = resultItems(paperSeeds, look);
        setStatus(`No tab could be read. Hover a TITLE ONLY tag to see why.${paperStatusNote(look)}`, 'error');
        return;
      }
      setProgress(total / (total + 1));
      setRunStep(total + 1, total + 1);
      // Pass 2 (reduce): stream the final synthesis.
      job = buildReduceJob(mode, state.notes, tray);
      state.result.meta = resultMeta(mode, usable.map((n) => ({ title: n.title, url: n.url })), tray);
      setStatus(`Writing the note from ${plural(usable.length, 'tab')}...`, 'busy');
    }

    state.result.refs = job.refs || null;
    // Paper lookups run while the model writes; they never fail the run.
    const paperJob = state.settings.paperLookup && paperSeeds.length
      ? lookupPapers(paperSeeds, signal).catch(() => null)
      : null;
    // The note is not shown while the model writes it, a few words at a
    // time: the status line counts the words, and the whole note appears at
    // once when it is done.
    const writingLabel = state.notes.length ? `Writing the note from ${plural(state.notes.filter((n) => n.status === 'done').length, 'tab')}` : 'Writing the note';
    let lastCount = 0;
    const streamed = await streamCompletion(job, (delta) => {
      state.result.markdown += delta;
      const words = wordCount(state.result.markdown);
      if (words - lastCount >= 10) {
        lastCount = words;
        setStatus(`${writingLabel}: ${words} words so far...`, 'busy');
      }
    }, signal, () => {
      state.result.markdown = '';
      lastCount = 0;
      setStatus('The model started repeating itself. Trying once more...', 'busy');
    });
    // A model that ran on was stopped mid-line: drop the unfinished line.
    if (streamed && streamed.capped) state.result.markdown = state.result.markdown.replace(/\n[^\n]*$/, '');
    state.result.markdown = cleanResult(state.result.markdown, mode, state.notes.length > 0);
    if (!state.result.markdown.trim()) throw new Error('The AI model sent back an empty answer. Try again, or pick a larger model in Settings.');
    state.result.markdown += titleOnlyLines(state.notes);
    const look = paperJob ? await paperJob : null;
    throwIfAborted(signal);
    if (look && look.papers.size) state.result.markdown += papersSection(look.papers);
    state.result.items = resultItems(paperSeeds, look);
    setProgress(null);
    let doneNote = paperStatusNote(look);
    if (state.runShortened) {
      doneNote = ' Some page text was shortened to fit the model. ' + (state.settings.provider === 'ollama'
        ? 'You can raise "Longest input for Ollama" in Settings, Advanced, if your computer has the memory.'
        : 'Giving the model a bigger context on your server avoids this.') + doneNote;
    }
    if (streamed && streamed.capped) {
      doneNote = (streamed.verdict === 'loop'
        ? ' The model kept repeating itself, so Sieve stopped it early. A larger model in Settings may do better.'
        : ' The answer ran very long, so Sieve stopped it early.') + doneNote;
    }
    if (tabs.length === 1 && !state.tipShown && !state.closeAfterRun) {
      state.tipShown = true;
      storageSet({ multiTabTipShown: true }).catch(() => {});
      state.notice = { lines: ['Tip: tick more tabs to compare them in one note.'] };
    }
    setStatus(`Done. ${wordCount(state.result.markdown)} words.${doneNote}`, 'ok');
    state.lastRunOk = true;
    if (state.settings.provider !== 'builtin' && state.connection !== 'ready') { state.connection = 'ready'; renderConnection(); }
  } catch (err) {
    setProgress(null);
    if (isAbortError(err)) {
      setStatus(state.result.markdown.trim() ? `Stopped. What was written so far is kept${state.closeAfterRun ? ', and no tabs were closed' : ''}.` : `Stopped.${state.closeAfterRun ? ' No tabs were closed.' : ''}`, '');
    } else if (err && err.code === 'OLLAMA_OFFLINE') {
      showOllamaOfflineNotice();
      setStatus('Ollama is not running.', 'error');
    } else {
      console.error('[Sieve]', err);
      state.error = err && err.message ? err.message : String(err);
      if (err && err.fromProvider) {
        state.errorAction = 'settings';
        if (state.settings.provider === 'openai') { state.connection = 'error'; renderConnection(); }
      }
      setStatus(err && err.fromProvider ? 'The AI provider did not answer. Details below.' : 'Something went wrong. Details below.', 'error');
    }
  } finally {
    if (state.result.refs) state.result.markdown = normalizeTagGroups(stripChatter(state.result.markdown));
    setRunning(false);
    setProgress(null);
    renderNotes();
    renderOutput();
    persistResult().catch((err) => console.warn('[Sieve] Could not save result:', err));
  }
}

function stopRun() {
  if (state.controller) state.controller.abort();
}

/* =========================================================================
   Mode 4: Instant Clean Dump (no AI)
   ========================================================================= */

async function buildCleanDump(tabs, tray, signal) {
  const metas = await Promise.all(tabs.map((t) => extractMetaFromTab(t)));
  const look = state.settings.paperLookup && metas.length
    ? await lookupPapers(metas.map((m) => ({ url: m.url, title: m.title, doi: m.doi })), signal)
    : null;
  const date = todayISO();
  const lines = [];
  if (metas.length) {
    lines.push(`## Sources (${metas.length})`, '');
    // One numbered line per page, with its details on one short line under it.
    metas.forEach((m, i) => {
      const title = (m.title || m.url).replace(/[[\]]/g, '');
      lines.push(`${i + 1}. [${title}](${m.url})`);
      const site = m.siteName && m.siteName.toLowerCase() !== domainOf(m.url).toLowerCase() ? m.siteName : '';
      const details = [domainOf(m.url), site, m.byline, m.published, cleanDoi(m.doi) ? `doi:${cleanDoi(m.doi)}` : ''].filter(Boolean);
      lines.push(`    - ${details.join(' · ')}`);
      const paper = look && look.papers.get(m.url);
      if (m.description && !(paper && paper.abstract)) lines.push(`    - ${m.description.replace(/\s*\n\s*/g, ' ')}`);
      if (paper) lines.push(...paperLines(paper));
    });
    lines.push('');
  }
  if (tray.length) {
    lines.push(`## Highlights (${tray.length})`, '');
    for (const item of tray) {
      const quoted = item.text.split('\n').map((l) => `> ${l}`).join('\n');
      const title = (item.title || 'Untitled').replace(/[[\]]/g, '');
      const when = item.timestamp ? ` / captured ${formatDateTime(item.timestamp)}` : '';
      lines.push(quoted, '>', `> [${title}](${item.url})${when}`, '');
    }
  }
  if (!lines.length) lines.push('Nothing selected.');
  const meta = resultMeta('dump', metas.map((m) => ({ title: m.title, url: m.url })), tray);
  if (metas.length !== 1 && !sharedGroupTitle(metas.map((m) => m.url))) {
    meta.title = `Tabs saved ${date}`;
    meta.slug = `tabs-${date}`;
  }
  return {
    markdown: lines.join('\n').trim() + '\n',
    meta,
    noAccess: metas.filter((m) => m.skipped === 'access').length,
    asleep: metas.filter((m) => m.skipped === 'asleep').length,
    look,
    items: resultItems(metas, look)
  };
}

/* =========================================================================
   Export
   ========================================================================= */

function buildExportMarkdown(result = state.result) {
  const m = result.meta || { title: 'Sieve note', source: '', date: todayISO(), mode: 'synthesis', sources: [] };
  // Properties Obsidian, Logseq and most Markdown tools read: one list of
  // source addresses (never a count), the format by its on-screen name, and a
  // sieve tag so every brief is easy to find later.
  const sources = m.sources && m.sources.length ? m.sources : (/^https?:/i.test(m.source || '') ? [m.source] : []);
  const fm = ['---', `title: ${yamlString(m.title)}`, `date: ${m.date || todayISO()}`];
  if (sources.length) {
    fm.push('sources:');
    for (const s of sources) fm.push(`  - ${yamlString(s)}`);
  }
  fm.push(`format: ${yamlString(MODES[m.mode]?.label || m.mode)}`, 'tags:', '  - sieve', 'generator: "Sieve"', '---', '');
  return `${fm.join('\n')}\n${exportBody(result)}\n`;
}

function exportFilename(result = state.result) {
  const m = result.meta;
  const slug = (m && m.slug) || slugify(m && m.title) || `sieve-${todayISO()}`;
  return `${slug}.md`;
}

async function copyText(text) {
  try {
    // Guard against a clipboard promise that never settles (e.g. a pending permission prompt).
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Clipboard timed out')), 1200))
    ]);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

// Splits a saved brief (YAML front matter + Markdown) into its title and body.
function splitBrief(fullMd) {
  const text = String(fullMd || '');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { title: '', body: text.trim() };
  let title = '';
  const t = m[1].match(/^title:\s*(.*)$/m);
  if (t) { try { title = JSON.parse(t[1]); } catch { title = t[1].replace(/^["']|["']$/g, ''); } }
  return { title, body: text.slice(m[0].length).trim() };
}

// The brief as HTML for pasting into Docs, Word, Notion or email, and for PDF.
// Checkbox items become plain box characters, since those apps drop styles.
function briefHtml(fullMd) {
  const { title, body } = splitBrief(fullMd);
  let html = renderMarkdown(body)
    .replace(/<span class="box done"[^>]*><\/span>/g, '\u2611 ')
    .replace(/<span class="box"[^>]*><\/span>/g, '\u2610 ')
    .replace(/<div class="table-wrap">([\s\S]*?)<\/div>/g, '$1');
  if (title) html = `<h1>${escapeHtml(title)}</h1>\n${html}`;
  return html;
}

// Copy for everyone: formatted text (headings, bullets, working links) for
// apps like Google Docs, Word, Notion and email, plus Markdown as the plain
// text, so Markdown editors still get Markdown. With "I use Obsidian" on,
// Copy gives only the Markdown with its properties, as notes apps expect.
async function copyBrief(fullMd) {
  if (state.settings.obsidian) return copyText(fullMd);
  const { title, body } = splitBrief(fullMd);
  const plain = title ? `# ${title}\n\n${body}\n` : `${body}\n`;
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard.write) throw new Error('no rich clipboard');
    const item = new ClipboardItem({
      'text/html': new Blob([briefHtml(fullMd)], { type: 'text/html' }),
      'text/plain': new Blob([plain], { type: 'text/plain' })
    });
    await Promise.race([
      navigator.clipboard.write([item]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Clipboard timed out')), 1200))
    ]);
    return true;
  } catch {
    return copyText(plain);
  }
}

// Opens the brief as a clean page and brings up the print dialog, where
// "Save as PDF" is one of the choices. The page title becomes the file name.
function saveBriefPdf(fullMd, filename) {
  const { title } = splitBrief(fullMd);
  const name = String(filename || title || 'Sieve note').replace(/\.md$/i, '');
  const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(name)}</title><style>
    @page { margin: 18mm 16mm; }
    body { font: 11pt/1.5 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #181715; max-width: 720px; margin: 24px auto; padding: 0 16px; }
    h1 { font-size: 18pt; line-height: 1.25; margin: 0 0 14px; }
    h2, h3, h4 { font: 600 9.5pt/1.3 "JetBrains Mono", "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace; text-transform: uppercase; letter-spacing: 0.06em; margin: 20px 0 6px; padding-top: 8px; border-top: 1px solid #C8C2B6; }
    a { color: #181715; text-decoration-color: #857F74; }
    ul, ol { padding-left: 20px; } li { margin: 3px 0; }
    blockquote { margin: 8px 0; padding-left: 10px; border-left: 2px solid #857F74; color: #4a4741; }
    table { border-collapse: collapse; width: 100%; font-size: 9.5pt; margin: 8px 0; }
    th, td { border-bottom: 1px solid #C8C2B6; padding: 5px 6px; text-align: left; vertical-align: top; }
    th { font: 600 8pt/1.3 ui-monospace, Menlo, Consolas, monospace; text-transform: uppercase; color: #64605A; }
    tr { break-inside: avoid; }
    code { font-size: 9.5pt; }
  </style></head><body>${briefHtml(fullMd)}</body></html>`;
  const url = URL.createObjectURL(new Blob([doc], { type: 'text/html;charset=utf-8' }));
  const win = window.open(url, '_blank');
  if (!win) return false;
  const go = () => { try { win.focus(); win.print(); } catch { /* the page stays open to print by hand */ } };
  if (win.document && win.document.readyState === 'complete') go();
  else win.addEventListener('load', go, { once: true });
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

function downloadMarkdown(text, filename) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// A long brief no longer fits in an obsidian:// address (Windows and some
// browsers cut links at a few thousand characters), so the note goes through
// the clipboard (Obsidian's "clipboard" option) and the address carries only
// its name. If copying fails, the text goes in the address as before.
async function sendToObsidian(text, title) {
  const s = state.settings;
  const safeName = String(title || 'Sieve note').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Sieve note';
  const folder = String(s.obsidianFolder || '').trim().replace(/^\/+|\/+$/g, '');
  const where = folder ? `file=${encodeURIComponent(`${folder}/${safeName}`)}` : `name=${encodeURIComponent(safeName)}`;
  const copied = await copyText(text);
  let url = `obsidian://new?${where}&${copied ? 'clipboard=true' : `content=${encodeURIComponent(text)}`}`;
  if (s.obsidianVault && s.obsidianVault.trim()) url += `&vault=${encodeURIComponent(s.obsidianVault.trim())}`;
  window.open(url, '_blank');
  return copied;
}

// Save & close is always there: with a brief of the ticked tabs it saves the
// brief, otherwise it saves their links and quotes. Copy, .md and Obsidian
// need a result, so they show only once there is one.
/* =========================================================================
   Archive sources (Settings > "Archive sources": the ARCHIVE button)
   ========================================================================= */

// Saves each page in the note to the Internet Archive's Wayback Machine and
// puts the archived copy next to the original link, so the note still works
// after a page changes or goes away. Off by default: it sends the pages'
// addresses (never their text) to archive.org, and the copies it makes are
// public. A copy from the last 7 days is reused instead of making a new one.
// Without an archive.org account, Save Page Now allows about 3 saves a
// minute, so Sieve waits between saves.

const ARCHIVE_ORIGINS = ['https://web.archive.org/*', 'https://archive.org/*'];
const ARCHIVE_LIMITS = { reuseDays: 7, gapMs: 20000, busyWaitMs: 60000, saveTimeoutMs: 90000, checkTimeoutMs: 15000, maxLinks: 30 };
const archiveRun = { running: false };

// Only pages anyone could open: no local, private-network or non-web addresses.
function isArchivable(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || /(^|\.)(localhost|local|internal|lan|home|example|test|invalid)$/.test(h)) return false;
  if (/^(10|127)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^\[|^0\./.test(h)) return false;
  if (/(^|\.)archive\.org$/.test(h)) return false;
  return true;
}

function archiveTimestampAge(ts) {
  const m = String(ts || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) return Infinity;
  const when = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return (Date.now() - when) / 86400000;
}

async function archiveFetch(url, ms) {
  return fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(ms) });
}

// A recent copy already in the Wayback Machine, or ''.
async function recentSnapshot(url) {
  try {
    const res = await archiveFetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, ARCHIVE_LIMITS.checkTimeoutMs);
    if (!res.ok) return '';
    const data = await res.json();
    const snap = data && data.archived_snapshots && data.archived_snapshots.closest;
    if (!snap || !snap.available || String(snap.status) !== '200') return '';
    if (archiveTimestampAge(snap.timestamp) > ARCHIVE_LIMITS.reuseDays) return '';
    return String(snap.url || '').replace(/^http:/, 'https:');
  } catch {
    return '';
  }
}

// Asks Save Page Now for a fresh copy. Resolves to the copy's address, or
// throws with code 'BUSY' (rate limit), 'BLOCKED' or 'FAILED'.
async function savePageNow(url) {
  let res;
  try {
    res = await archiveFetch(`https://web.archive.org/save/${url}`, ARCHIVE_LIMITS.saveTimeoutMs);
  } catch {
    throw sieveError('FAILED', 'The Wayback Machine did not answer in time.');
  }
  if (res.status === 429) throw sieveError('BUSY', 'The Wayback Machine asked Sieve to slow down.');
  const runtime = res.headers.get('x-archive-wayback-runtime-error') || '';
  if (runtime || res.status === 403 || res.status === 451) throw sieveError('BLOCKED', runtime || `The Wayback Machine won't save this page (HTTP ${res.status}).`);
  const loc = res.headers.get('content-location');
  if (loc && /^\/web\/\d{14}/.test(loc)) return `https://web.archive.org${loc}`;
  const memento = (res.headers.get('link') || '').match(/<(https?:\/\/web\.archive\.org\/web\/\d{14}[^>]*)>;\s*rel="memento"/);
  if (memento) return memento[1];
  if (/^https:\/\/web\.archive\.org\/web\/\d{14}/.test(res.url)) return res.url;
  // Some answers are a "saving..." page with no address yet; the copy shows up
  // in the index a little later.
  const later = await recentSnapshot(url);
  if (later) return later;
  throw sieveError('FAILED', `The Wayback Machine didn't say where the copy is (HTTP ${res.status}).`);
}

function archiveUrlsFor(result) {
  const m = result.meta || {};
  const urls = [...(result.tabUrls || []), ...(m.sources || []), ...(/^https?:/i.test(m.source || '') ? [m.source] : [])];
  const archived = result.archived || {};
  return [...new Set(urls)].filter((u) => isArchivable(u) && !archived[u]).slice(0, ARCHIVE_LIMITS.maxLinks);
}

async function archiveSources() {
  if (archiveRun.running) return;
  const result = state.result;
  if (!result.markdown.trim()) return;
  const urls = archiveUrlsFor(result);
  if (!urls.length) {
    const done = Object.keys(result.archived || {}).length;
    toast(done ? 'Every page in this note already has an archived copy.' : 'This note has no public pages to archive.');
    return;
  }
  archiveRun.running = true;
  els.archiveBtn.disabled = true;
  result.archived = result.archived || {};
  const isCurrent = () => state.result === result;
  const show = () => { if (isCurrent()) { renderOutput(); persistResult().catch(() => {}); } };
  let saved = 0;
  let reused = 0;
  const failed = [];
  let stoppedBusy = false;
  let lastSave = 0;
  try {
    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      if (isCurrent()) setStatus(`Archiving ${i + 1} of ${urls.length}: ${domainOf(url)}...`, 'busy');
      const recent = await recentSnapshot(url);
      if (recent) {
        result.archived[url] = recent;
        reused += 1;
        show();
        continue;
      }
      const wait = lastSave ? ARCHIVE_LIMITS.gapMs - (Date.now() - lastSave) : 0;
      if (wait > 0) await sleep(wait);
      let snap = '';
      for (let attempt = 0; attempt < 2 && !snap; attempt += 1) {
        try {
          lastSave = Date.now();
          snap = await savePageNow(url);
        } catch (err) {
          if (err.code === 'BUSY' && attempt === 0) {
            if (isCurrent()) setStatus('The Wayback Machine is busy. Waiting a minute before the next page...', 'busy');
            await sleep(ARCHIVE_LIMITS.busyWaitMs);
            continue;
          }
          if (err.code === 'BUSY') stoppedBusy = true;
          else failed.push(domainOf(url));
          break;
        }
      }
      if (stoppedBusy) break;
      if (snap) {
        result.archived[url] = snap;
        saved += 1;
        show();
      }
    }
  } finally {
    archiveRun.running = false;
    els.archiveBtn.disabled = false;
    show();
  }
  const got = saved + reused;
  const parts = [];
  if (got) parts.push(`Archived ${plural(got, 'page')}${reused ? ` (${reused} already had a recent copy)` : ''}.`);
  if (failed.length) parts.push(`Couldn't archive ${failed.join(', ')}.`);
  if (stoppedBusy) parts.push('The Wayback Machine is busy, so Sieve stopped. Press ARCHIVE again in a few minutes for the rest.');
  if (!parts.length) parts.push('Nothing was archived.');
  if (isCurrent()) setStatus(parts.join(' '), got && !failed.length && !stoppedBusy ? 'ok' : '');
}

// Puts "(archived copy)" after the first link of each numbered line whose
// page has a copy: the Sources list and the Links & Quotes Only entries.
function addArchiveLinks(md, archived) {
  if (!archived || !Object.keys(archived).length) return md;
  return String(md).split('\n').map((line) => {
    if (!/^\s*\d+\.\s/.test(line) || /\]\(https:\/\/web\.archive\.org\//.test(line)) return line;
    return line.replace(/(\[[^\]]*\]\(([^)\s]+)\))/, (m, link, url) => (archived[url] ? `${link} ([archived copy](${archived[url]}))` : m));
  }).join('\n');
}

/* ==================================================================   Zotero (Settings > "I use Zotero"; the bridge itself is zotero.js)
   ========================================================================= */

// Zotero items for the note on screen: papers with their details, other tabs
// as web pages. Notes saved before 1.0.1 have no item list, so their tab
// addresses are sent as plain web pages.
function zoteroItems(result = state.result) {
  const list = Array.isArray(result.items) && result.items.length
    ? result.items
    : (result.tabUrls || []).map((url) => ({ url, title: (state.tabs.find((t) => tabUrl(t) === url) || {}).title || url }));
  return list.map((it) => {
    const p = it.paper;
    if (p) {
      return {
        type: p.venue ? 'journalArticle' : (p.arxiv ? 'preprint' : 'journalArticle'),
        title: p.title,
        authors: p.authors,
        date: p.year ? String(p.year) : '',
        container: p.venue || (p.arxiv ? 'arXiv' : ''),
        volume: p.volume,
        pages: p.pages,
        doi: p.doi,
        url: p.doi ? `https://doi.org/${p.doi}` : (p.arxiv ? `https://arxiv.org/abs/${p.arxiv}` : it.url),
        abstract: p.abstract
      };
    }
    return {
      type: 'webpage',
      title: it.title || it.url,
      authors: it.byline ? [{ name: it.byline }] : [],
      date: /^\d{4}/.test(it.published || '') ? it.published.slice(0, 10) : '',
      container: it.siteName || domainOf(it.url),
      url: it.url
    };
  });
}

async function sendNoteToZotero() {
  const items = zoteroItems();
  if (!items.length) {
    toast('This note has no tabs to send to Zotero.');
    return;
  }
  els.zoteroBtn.disabled = true;
  try {
    const n = await sendToZotero(items);
    flashButton(els.zoteroBtn, 'Sent \u2713');
    toast(`Sent ${plural(n, 'item')} to Zotero, into the collection you have open there.`);
  } catch (err) {
    if (err && err.code === 'ZOTERO_OFFLINE') {
      downloadRis(items, exportFilename().replace(/\.md$/, '.ris'));
      toast("Zotero isn't open, so Sieve saved a .ris file instead. Open it in Zotero, or start Zotero and press ZOTERO again.", 6000);
    } else {
      flashButton(els.zoteroBtn, 'Failed', false);
      toast(err && err.message ? err.message : "Zotero didn't take the items.", 5000);
    }
  } finally {
    els.zoteroBtn.disabled = false;
  }
}

// Copy, PDF, .md and the rest show only under a finished note.
function updateExportButtons() {
  els.exportBar.hidden = !state.result.markdown.trim() || state.running;
}

/* =========================================================================
   Save Brief & Close Checked Tabs + Session Archive
   ========================================================================= */

function resultCovers(tabs) {
  const urls = state.result.tabUrls;
  if (!state.result.markdown.trim() || !Array.isArray(urls) || !urls.length) return false;
  return tabs.every((t) => urls.includes(tabUrl(t)));
}

// The main button. When the ticked tabs have no note yet and AI is set up, it
// writes one first, then saves and closes. If the note fails or is stopped,
// no tab is closed.
async function saveNoteAndClose() {
  if (state.running) { stopRun(); return; }
  const plan = planRun();
  const tabs = plan.tabs;
  if (!tabs.length) {
    setStatus('Tick the tabs you want to close first.');
    return;
  }
  if (closePlan(plan).writes) {
    state.closeAfterRun = true;
    try {
      await runSieve();
    } finally {
      state.closeAfterRun = false;
    }
    if (!state.lastRunOk || !resultCovers(tabs)) { updateRunControls(); return; }
    // Close the tabs the note was written from, not whatever is ticked now.
    const ids = new Set(tabs.map((t) => t.id));
    const live = state.tabs.filter((t) => ids.has(t.id));
    if (!live.length) { updateRunControls(); return; }
    await saveBriefAndClose(live);
    return;
  }
  await saveBriefAndClose(tabs);
}

async function saveBriefAndClose(tabsArg) {
  if (state.running) return;
  const tabs = tabsArg || checkedTabs();
  if (!tabs.length) {
    setStatus('Tick the tabs you want to close first.');
    return;
  }
  els.closeTabsBtn.disabled = true;
  try {
    // The brief on screen is saved only if it was made from these tabs.
    // Otherwise (no brief, an older brief, or a brief of other tabs) Sieve
    // saves the links and quotes of the ticked tabs and leaves the brief alone.
    let saved = state.result;
    let generated = '';
    if (!resultCovers(tabs)) {
      const hadBrief = Boolean(state.result.markdown.trim());
      setStatus(hadBrief ? 'The note on screen is for other tabs. Saving links and quotes for these instead...' : 'Saving the links and quotes...', 'busy');
      const dump = await buildCleanDump(tabs, state.tray);
      saved = { markdown: dump.markdown, meta: dump.meta, refs: null, tabUrls: tabs.map(tabUrl), items: dump.items };
      if (hadBrief) {
        generated = 'other';
      } else {
        state.result = saved;
        state.error = '';
        renderOutput();
        generated = 'dump';
      }
    }
    const markdownBrief = buildExportMarkdown(saved);
    // A closed tab group keeps its name in Closed tabs. Other sets get a
    // name from their tab titles when the drawer shows them (sessionName).
    const groupName = tabs.length > 1 ? sharedGroupTitle(tabs.map(tabUrl)) : '';
    const session = {
      id: Date.now(),
      date: new Date().toISOString(),
      title: groupName ? truncate(groupName, 60) : '',
      mode: saved.meta?.mode || 'synthesis',
      markdownBrief,
      tabs: tabs.map((t) => ({ title: t.title, url: tabUrl(t) }))
    };
    const { closedSessions } = await chrome.storage.local.get('closedSessions');
    const sessions = [session, ...(Array.isArray(closedSessions) ? closedSessions : [])].slice(0, LIMITS.maxArchive);
    await storageSet({ closedSessions: sessions });
    state.sessions = sessions;
    renderArchive();
    await persistResult();

    let exportNote = '';
    const how = state.settings.closeExport;
    if (how === 'copy') exportNote = (await copyBrief(markdownBrief)) ? ' Note copied.' : ' Copying failed, but the note is saved in Closed tabs.';
    else if (how === 'download') { downloadMarkdown(markdownBrief, exportFilename(saved)); exportNote = ' Note downloaded.'; }
    else if (how === 'obsidian' && state.settings.obsidian) { await sendToObsidian(markdownBrief, saved.meta?.title); exportNote = ' Sent to Obsidian.'; }

    // Never close the last tab of the window (that would close the panel too).
    const ids = tabs.map((t) => t.id);
    const all = await chrome.tabs.query({ windowId: state.windowId });
    if (all.every((t) => ids.includes(t.id))) await chrome.tabs.create({ windowId: state.windowId, active: true });
    await chrome.tabs.remove(ids);

    state.checked.clear();
    state.userTouchedSelection = false;
    await refreshTabs();
    state.lastClosed = session.id;
    // The note on screen now belongs to closed tabs; the next tick clears it.
    state.resultClosed = generated !== 'other';
    state.notice = {
      lines: [generated === 'other'
        ? `Closed ${plural(ids.length, 'tab')}. The note on screen was made from other tabs, so the links and quotes of these tabs are saved in Closed tabs instead.${exportNote}`
        : `Closed ${plural(ids.length, 'tab')}. The ${generated ? 'links and quotes are' : 'note is'} saved in Closed tabs.${exportNote}`],
      actionLabel: `Reopen ${plural(ids.length, 'tab')}`,
      action: 'undo-close'
    };
    renderOutput();
    els.output.scrollIntoView({ block: 'start' });
    setStatus('Ready');
    flashButton(els.closeTabsBtn, `Saved & closed ${plural(ids.length, 'tab')} \u2713`);
  } catch (err) {
    console.error('[Sieve]', err);
    setStatus(`Could not finish: ${err.message}`, 'error');
  } finally {
    updateRunControls();
  }
}

function stripFrontmatter(md) {
  return String(md || '').replace(/^---\n[\s\S]*?\n---\n*/, '');
}

// A tab title without the site name most sites add at the end
// ("Sleep spindles - Nature Neuroscience" becomes "Sleep spindles").
function shortTabTitle(t) {
  const title = String(t.title || domainOf(t.url || '') || 'Untitled page').trim();
  const cut = title.split(/\s+[-|\u2013\u2014\u00b7]\s+/)[0].trim();
  return truncate(cut.length >= 12 ? cut : title, 30);
}

// What a closed session is called in the drawer. A tab group keeps its name.
// Other sets are named after their first three tabs, so sets that start with
// the same page can still be told apart (older sessions stored
// "First tab + N more", which is worked out again here).
function sessionName(s) {
  const tabs = Array.isArray(s.tabs) ? s.tabs : [];
  const stored = String(s.title || '').trim();
  if (stored && (tabs.length < 2 || !/\+ \d+ more$/.test(stored))) return stored;
  if (!tabs.length) return stored || 'Sieve session';
  const names = [];
  for (const t of tabs) {
    const n = shortTabTitle(t);
    if (!names.includes(n)) names.push(n);
    if (names.length === 3) break;
  }
  // The tab count is on the line above, so the name is only the titles.
  return names.join(' · ');
}

function sessionMatches(s, q) {
  if (!q) return true;
  const hay = [sessionName(s), ...(s.tabs || []).map((t) => `${t.title || ''} ${t.url || ''}`)].join(' ').toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function renderArchive() {
  const list = els.archiveList;
  list.textContent = '';
  // A find box once the list is long enough to need one.
  const findable = state.sessions.length >= 8;
  els.sessionFindWrap.hidden = !findable;
  if (!findable) els.sessionFind.value = '';
  const q = els.sessionFind.value.trim().toLowerCase();
  const shown = state.sessions.filter((s) => sessionMatches(s, q));
  els.archiveNoMatch.hidden = !q || shown.length > 0;
  for (const s of shown) {
    const li = document.createElement('li');
    li.className = 'archive-item';
    li.dataset.sessionId = String(s.id);

    const head = document.createElement('div');
    head.className = 'archive-head';
    const count = document.createElement('span');
    count.className = 'archive-kind';
    count.textContent = `${plural(s.tabs.length, 'tab')} / ${(MODES[s.mode]?.label || 'Note')}`;
    const date = document.createElement('span');
    date.className = 'archive-date';
    date.textContent = formatShortDate(s.date);
    date.title = formatDateTime(s.date);
    head.append(count, date);

    const title = document.createElement('div');
    title.className = 'archive-title';
    const name = sessionName(s);
    title.textContent = name;
    title.title = (s.tabs || []).map((t) => t.title || t.url).join('\n');

    // The name opens the note and its tab list; Copy sits in there.
    const open = state.openArchiveIds.has(s.id);
    title.setAttribute('role', 'button');
    title.tabIndex = 0;
    title.setAttribute('aria-expanded', String(open));
    title.dataset.archiveAction = 'view';
    title.dataset.sessionId = String(s.id);
    const actions = document.createElement('div');
    actions.className = 'archive-actions';
    actions.append(
      archiveButton(`Restore ${plural(s.tabs.length, 'tab')}`, 'restore', s.id),
      archiveButton('Delete', 'delete', s.id)
    );

    li.append(head, title, actions);

    if (open) {
      const detail = document.createElement('div');
      detail.className = 'archive-detail';
      const tabsList = document.createElement('ul');
      tabsList.className = 'archive-tabs';
      for (const t of s.tabs) {
        const tli = document.createElement('li');
        const a = document.createElement('a');
        a.href = t.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = t.title || t.url;
        a.title = t.url;
        tli.appendChild(a);
        tabsList.appendChild(tli);
      }
      const brief = document.createElement('div');
      brief.className = 'archive-brief md';
      brief.innerHTML = renderMarkdown(stripFrontmatter(s.markdownBrief));
      const copy = archiveButton('Copy note', 'copy', s.id);
      copy.classList.add('archive-copy');
      detail.append(copy, tabsList, brief);
      li.appendChild(detail);
    }
    list.appendChild(li);
  }
  els.sessionsCount.textContent = state.sessions.length ? String(state.sessions.length) : '';
  els.archiveEmpty.hidden = state.sessions.length > 0;
}

function archiveButton(label, action, id) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn btn-small' + (action === 'delete' ? ' btn-danger' : '');
  b.textContent = label;
  b.dataset.archiveAction = action;
  b.dataset.sessionId = String(id);
  return b;
}

async function restoreSession(session) {
  let opened = 0;
  for (const t of session.tabs) {
    if (!/^(https?|file):/i.test(t.url || '')) continue;
    try {
      await chrome.tabs.create({ windowId: state.windowId, url: t.url, active: false });
      opened += 1;
    } catch (err) {
      console.warn('[Sieve] Could not restore tab:', t.url, err);
    }
  }
  // The reopened tabs should be in view, not behind a folded list.
  if (opened && state.listFolded) setListFolded(false, { save: false });
  return opened;
}

async function handleArchiveAction(action, id, btn) {
  const session = state.sessions.find((s) => s.id === id);
  if (!session) return;
  if (action === 'view') {
    if (state.openArchiveIds.has(id)) state.openArchiveIds.delete(id);
    else state.openArchiveIds.add(id);
    renderArchive();
    const again = els.archiveList.querySelector(`.archive-title[data-session-id="${id}"]`);
    if (again) again.focus({ preventScroll: true });
  } else if (action === 'copy') {
    const ok = await copyBrief(session.markdownBrief);
    flashButton(btn, ok ? 'Copied \u2713' : 'Copy failed', ok);
  } else if (action === 'restore') {
    const opened = await restoreSession(session);
    flashButton(btn, opened === session.tabs.length ? `Restored \u2713` : `Restored ${opened} of ${session.tabs.length}`, opened > 0);
  } else if (action === 'delete') {
    const sessions = state.sessions.filter((s) => s.id !== id);
    state.openArchiveIds.delete(id);
    if (state.lastClosed === id) {
      state.lastClosed = null;
      if (state.notice && state.notice.action === 'undo-close') { state.notice = null; renderOutput(); }
    }
    state.sessions = sessions;
    await chrome.storage.local.set({ closedSessions: sessions });
    renderArchive();
  }
}

/* =========================================================================
   About window
   ========================================================================= */

let aboutOpener = null;

function openAboutModal() {
  aboutOpener = document.activeElement;
  els.aboutVersion.textContent = `Version ${chrome.runtime.getManifest().version}`;
  if (!els.aboutModal.open) els.aboutModal.showModal();
  els.closeAbout.focus();
}

/* =========================================================================
   Settings drawer
   ========================================================================= */

let drawerTrigger = null;

function openDrawer(drawer, trigger) {
  closeDrawer({ restoreFocus: false });
  drawer.hidden = false;
  els.scrim.hidden = false;
  els.app.inert = true;
  drawerTrigger = trigger || null;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
  const closeBtn = drawer.querySelector('[data-close-drawer]');
  if (closeBtn) closeBtn.focus();
}

function closeDrawer({ restoreFocus = true } = {}) {
  const open = [els.settingsDrawer, els.sessionsDrawer].filter((d) => !d.hidden);
  if (!open.length) return false;
  open.forEach((d) => { d.hidden = true; });
  els.scrim.hidden = true;
  els.app.inert = false;
  [els.openSettings, els.openSessions].forEach((b) => b.setAttribute('aria-expanded', 'false'));
  if (restoreFocus && drawerTrigger) drawerTrigger.focus();
  drawerTrigger = null;
  return true;
}

function openSettings(trigger) {
  renderSettingsForm();
  if (state.settings.provider === 'builtin') checkBuiltin();
  openDrawer(els.settingsDrawer, trigger || els.openSettings);
}

function openSessions() {
  renderArchive();
  openDrawer(els.sessionsDrawer, els.openSessions);
}

async function focusTab(tabId) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab && typeof tab.windowId === 'number') await chrome.windows.update(tab.windowId, { focused: true });
  } catch (err) {
    console.warn('[Sieve] Could not switch to tab:', err);
  }
}

function renderSettingsForm() {
  const s = state.settings;
  document.querySelectorAll('input[name="provider"]').forEach((r) => { r.checked = r.value === s.provider; });
  document.querySelectorAll('[data-provider-panel]').forEach((p) => { p.hidden = p.dataset.providerPanel !== s.provider; });
  document.querySelectorAll('[data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    if (key === 'ollamaModel') return;
    el.value = s[key] ?? '';
  });
  ensureModelOption(s.ollamaModel);
  renderServerPresets();
  els.showPinned.checked = Boolean(s.showPinned);
  els.paperLookup.checked = Boolean(s.paperLookup);
  els.useZotero.checked = Boolean(s.zotero);
  els.useArchive.checked = Boolean(s.archive);
  els.archiveBtn.hidden = !s.archive;
  els.zoteroBtn.hidden = !s.zotero;
  renderObsidianSetting();
  document.querySelectorAll('input[name="outputMode"]').forEach((r) => { r.checked = r.value === s.outputMode; });
}

// "I use Obsidian" shows the Obsidian button, its vault and folder fields, and
// the Save & close choice that sends to Obsidian.
function renderObsidianSetting() {
  const on = Boolean(state.settings.obsidian);
  els.useObsidian.checked = on;
  els.obsidianFields.hidden = !on;
  els.obsidianBtn.hidden = !on;
  const opt = document.querySelector('select[data-setting="closeExport"] option[value="obsidian"]');
  if (opt) opt.hidden = opt.disabled = !on;
}

function ensureModelOption(name) {
  const select = els.ollamaModelSelect;
  if (name && ![...select.options].some((o) => o.value === name)) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    select.appendChild(opt);
  }
  select.value = name || '';
}

function readSettingValue(el) {
  const key = el.dataset.setting;
  if (el.type === 'number') {
    const n = Number(el.value);
    if (!Number.isFinite(n)) return DEFAULT_SETTINGS[key];
    const min = el.min !== '' ? Number(el.min) : -Infinity;
    const max = el.max !== '' ? Number(el.max) : Infinity;
    return Math.min(max, Math.max(min, n));
  }
  return el.value.trim();
}

// Host-permission pattern for an Ollama address other than this computer's
// default (127.0.0.1 and localhost are allowed at install), or null.
function customOllamaOrigin() {
  const o = originPattern(state.settings.ollamaUrl);
  return o && !/^http:\/\/(127\.0\.0\.1|localhost)\/\*$/.test(o) ? o : null;
}

async function refreshOllamaModels({ silent = false } = {}) {
  const base = normalizeBase(state.settings.ollamaUrl) || DEFAULT_SETTINGS.ollamaUrl;
  els.ollamaStatus.textContent = `Checking Ollama at ${base} ...`;
  els.ollamaStatus.className = 'hint mono';
  els.refreshModels.disabled = true;
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (res.status === 403) throw new Error('Ollama blocked the request. Reload Sieve on the chrome://extensions page.');
    if (!res.ok) throw new Error(`Ollama answered with an error (${res.status}).`);
    const data = await res.json();
    const models = (data.models || [])
      .map((m) => ({ name: m.name || m.model, size: m.size }))
      .filter((m) => m.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    const select = els.ollamaModelSelect;
    select.textContent = '';
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = m.size ? `${m.name}  (${(m.size / 1e9).toFixed(1)} GB)` : m.name;
      select.appendChild(opt);
    }
    const names = models.map((m) => m.name);
    state.ollamaSizes = Object.fromEntries(models.map((m) => [m.name, m.size || 0]));
    let chosen = state.settings.ollamaModel;
    if (!names.includes(chosen)) {
      chosen = PREFERRED_OLLAMA_MODELS.find((m) => names.includes(m)) || names[0] || state.settings.ollamaModel;
    }
    if (!names.length) {
      ensureModelOption(chosen);
      els.ollamaStatus.textContent = `Ollama is running but has no models. Install one with: ollama pull ${DEFAULT_SETTINGS.ollamaModel}`;
      els.ollamaStatus.className = 'hint mono error';
      state.connection = 'no-models';
    } else {
      select.value = chosen;
      els.ollamaStatus.textContent = `Connected. ${plural(names.length, 'model')} installed.`;
      els.ollamaStatus.className = 'hint mono ok';
      state.connection = 'ready';
    }
    if (chosen !== state.settings.ollamaModel) await saveSettings({ ollamaModel: chosen });
  } catch (err) {
    const custom = customOllamaOrigin();
    let msg = err.message;
    if (custom && !isOriginCovered(custom)) msg = `Sieve needs your OK to reach ${domainOf(base) || base}. Press REFRESH and allow it.`;
    else if (err && (err.name === 'TimeoutError' || err instanceof TypeError)) msg = `Ollama isn't running at ${base}. If you have it, open the Ollama app. If not, it's a free download from ollama.com, or pick Chrome's built-in AI above.`;
    els.ollamaStatus.textContent = msg;
    els.ollamaStatus.className = 'hint mono error';
    state.connection = 'offline';
    ensureModelOption(state.settings.ollamaModel);
  } finally {
    els.refreshModels.disabled = false;
    if (state.settings.provider === 'ollama') renderConnection();
  }
}

// Host with port, e.g. 127.0.0.1:8080, for messages about a server.
function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

function serverPresetFor(url) {
  const b = normalizeBase(url).toLowerCase();
  return Object.values(SERVER_PRESETS).find((p) => p.url === b) || null;
}

function serverOrigin() {
  return originPattern(normalizeBase(state.settings.openaiBaseUrl));
}

function renderServerPresets() {
  const b = normalizeBase(state.settings.openaiBaseUrl).toLowerCase();
  document.querySelectorAll('[data-server-preset]').forEach((btn) => {
    const preset = SERVER_PRESETS[btn.dataset.serverPreset];
    btn.setAttribute('aria-pressed', String(Boolean(preset && preset.url === b)));
  });
}

function setServerStatus(text, kind = '') {
  els.serverStatus.textContent = text;
  els.serverStatus.className = `hint mono ${kind}`.trim();
}

// Asks the server for its models (GET /v1/models) to check that it answers
// and to fill the model suggestions. With one model and none typed in, that
// model is picked (llama-server serves one).
async function refreshServerModels({ silent = false } = {}) {
  const s = state.settings;
  const base = normalizeBase(s.openaiBaseUrl);
  renderServerPresets();
  if (!base) {
    setServerStatus('Add the server address, or press one of the buttons above.');
    state.connection = 'not-set';
    if (s.provider === 'openai') renderConnection();
    return;
  }
  const where = hostOf(base) || base;
  const allowed = isOriginCovered(serverOrigin());
  setServerStatus(`Checking ${where} ...`);
  els.refreshServerModels.disabled = true;
  try {
    let res;
    try {
      res = await fetch(`${base}/models`, { headers: serverHeaders(s, false), signal: AbortSignal.timeout(5000) });
    } catch (err) {
      // Without Chrome's OK, a server that doesn't allow other origins can't
      // be checked yet. That isn't a failure: Distill asks for the OK.
      if (!allowed) {
        setServerStatus(`Press REFRESH and allow Sieve to reach ${where}.`);
        state.connection = s.openaiModel ? 'ready' : 'not-set';
        return;
      }
      throw err;
    }
    if (res.status === 401 || res.status === 403) {
      setServerStatus(s.openaiApiKey ? 'The server did not accept the API key.' : 'The server wants an API key.', 'error');
      state.connection = 'error';
      return;
    }
    if (!res.ok) {
      // Some servers have no model list. The model name typed in still works.
      setServerStatus(s.openaiModel
        ? `Connected. The server doesn't list its models, so Sieve will use "${s.openaiModel}".`
        : "Connected, but the server doesn't list its models. Type the model name.", s.openaiModel ? 'ok' : 'error');
      state.connection = s.openaiModel ? 'ready' : 'not-set';
      return;
    }
    const data = await res.json().catch(() => ({}));
    const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
    const names = [...new Set(list.map((m) => (m && (m.id || m.name || m.model)) || '').filter(Boolean))].sort((a, b) => a.localeCompare(b));
    els.openaiModelList.textContent = '';
    for (const name of names.slice(0, 500)) {
      const opt = document.createElement('option');
      opt.value = name;
      els.openaiModelList.appendChild(opt);
    }
    let model = s.openaiModel;
    if (!model && names.length === 1) {
      model = names[0];
      await saveSettings({ openaiModel: model });
      els.openaiModelInput.value = model;
    }
    if (!model) {
      setServerStatus(names.length
        ? `Connected. ${plural(names.length, 'model')} found. Pick one in Model name.`
        : 'Connected, but no model is loaded. Load one in your server, then press REFRESH.', 'error');
      state.connection = 'not-set';
    } else if (names.length && !names.includes(model)) {
      setServerStatus(`Connected. "${model}" isn't in the server's list of ${plural(names.length, 'model')}. Pick one from the list if the note fails.`);
      state.connection = 'ready';
    } else {
      setServerStatus(`Connected. Using ${model}.`, 'ok');
      state.connection = 'ready';
    }
  } catch (err) {
    const msg = err && err.name === 'TimeoutError'
      ? `${where} took too long to answer. Check that the server is running.`
      : `Nothing answered at ${base}. Check that the server is running and that the address ends in /v1.`;
    setServerStatus(msg, 'error');
    state.connection = 'error';
  } finally {
    els.refreshServerModels.disabled = false;
    if (s.provider === 'openai') renderConnection();
    if (!silent) updateRunControls();
  }
}

// Asks for Chrome's OK to reach the server inside the click, then checks it.
function checkServerFromClick() {
  const o = serverOrigin();
  const ask = o && !isOriginCovered(o) ? requestOrigins([o]) : null;
  if (!ask) { refreshServerModels(); return; }
  ask.then(async () => {
    await refreshGrantedOrigins();
    refreshServerModels();
  });
}

async function checkBuiltin() {
  const avail = await builtinAvailability();
  const text = {
    unsupported: 'This browser does not have it. It needs Chrome 138 or newer.',
    unavailable: 'Not available on this device (hardware, disk space, or a work policy).',
    downloadable: 'The model is not downloaded yet. Press DOWNLOAD MODEL.',
    downloading: 'The model is downloading...',
    available: 'Ready on this device.'
  }[avail] || `Status: ${avail}`;
  if (state.settings.provider === 'builtin') {
    state.connection = avail === 'available' ? 'ready' : avail;
    renderConnection();
  }
  els.builtinStatus.textContent = text;
  els.builtinStatus.className = `hint mono ${avail === 'available' ? 'ok' : (avail === 'unsupported' || avail === 'unavailable' ? 'error' : '')}`;
  els.prepareBuiltin.disabled = !(avail === 'downloadable' || avail === 'downloading');
  return avail;
}

async function prepareBuiltin() {
  // Called directly from a click so Chrome sees the user activation it requires.
  els.prepareBuiltin.disabled = true;
  els.builtinStatus.textContent = 'Starting the download...';
  try {
    const { session } = await createBuiltinSession('You are a helpful assistant.', null, (loaded) => {
      els.builtinStatus.textContent = `Downloading... ${Math.round((loaded || 0) * 100)}%`;
    });
    session.destroy();
    await checkBuiltin();
  } catch (err) {
    els.builtinStatus.textContent = err.message;
    els.builtinStatus.className = 'hint mono error';
    els.prepareBuiltin.disabled = false;
  }
}

/* =========================================================================
   Minimal, safe Markdown renderer (HTML is escaped before formatting)
   ========================================================================= */

function safeHref(url) {
  const decoded = url.replace(/&amp;/g, '&');
  return /^(https?:|mailto:|file:)/i.test(decoded) ? url : null;
}

function renderInline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, label, url) => {
    const href = safeHref(url);
    return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
  });
  s = s.replace(/(?<![\w"'=>/])(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g,
    (m, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => `<code>${escapeHtml(codes[Number(n)])}</code>`);
  return s;
}

function splitTableRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const listStack = [];
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${renderInline(para.join(' '))}</p>`);
      para = [];
    }
  };
  const closeLists = () => {
    while (listStack.length) out.push(`</li></${listStack.pop().type}>`);
  };
  const openItem = (type, indent, html, cls) => {
    let top = listStack[listStack.length - 1];
    while (top && indent < top.indent) {
      out.push(`</li></${top.type}>`);
      listStack.pop();
      top = listStack[listStack.length - 1];
    }
    if (top && indent === top.indent) {
      if (top.type !== type) {
        out.push(`</li></${top.type}>`);
        listStack.pop();
        out.push(`<${type}>`);
        listStack.push({ type, indent });
      } else {
        out.push('</li>');
      }
    } else {
      out.push(`<${type}>`);
      listStack.push({ type, indent });
    }
    out.push(`<li${cls}>${html}`);
  };

  const isTableSep = (l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) {
      flushPara();
      closeLists();
      const code = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) {
        code.push(lines[i]);
        i += 1;
      }
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      flushPara();
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      flushPara();
      closeLists();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      closeLists();
      out.push('<hr>');
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      closeLists();
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1;
      const th = headers.map((h) => `<th>${renderInline(h)}</th>`).join('');
      const tb = rows.map((r) => `<tr>${headers.map((_, c) => `<td>${renderInline(r[c] ?? '')}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      flushPara();
      closeLists();
      const quote = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      i -= 1;
      out.push(`<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`);
      continue;
    }

    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flushPara();
      const indent = item[1].replace(/\t/g, '    ').length;
      const type = /\d/.test(item[2]) ? 'ol' : 'ul';
      const task = item[3].match(/^\[( |x|X)\]\s*(.*)$/);
      if (task) {
        const done = task[1].toLowerCase() === 'x';
        openItem(type, indent, `<span class="box${done ? ' done' : ''}" aria-hidden="true"></span><span>${renderInline(task[2])}</span>`, ' class="task"');
      } else {
        openItem(type, indent, renderInline(item[3]), '');
      }
      continue;
    }

    if (listStack.length && /^\s{2,}\S/.test(line)) {
      out.push(' ' + renderInline(line.trim()));
      continue;
    }

    closeLists();
    para.push(line.trim());
  }
  flushPara();
  closeLists();
  return out.join('\n');
}

/* =========================================================================
   Events
   ========================================================================= */

function bindEvents() {
  els.openSettings.addEventListener('click', () => openSettings(els.openSettings));
  els.connPill.addEventListener('click', () => openSettings(els.connPill));
  els.openSessions.addEventListener('click', openSessions);
  document.querySelectorAll('[data-close-drawer]').forEach((b) => b.addEventListener('click', () => closeDrawer()));
  els.scrim.addEventListener('click', () => closeDrawer());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey) {
      if (els.aboutModal.open || !els.welcome.hidden) return;
      if (e.target.closest && e.target.closest('.drawer')) return;
      e.preventDefault();
      if (!state.running) runSieve();
      return;
    }
    if (e.key !== 'Escape' || els.aboutModal.open) return;
    if (state.running) {
      e.preventDefault();
      stopRun();
      return;
    }
    if (closeDrawer()) e.preventDefault();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !state.running) checkConnection();
  });

  // 01 / Open tabs: the whole row toggles; [↗] switches to the tab.
  els.tabList.addEventListener('click', (e) => {
    const jump = e.target.closest('button[data-jump-tab-id]');
    if (jump) {
      focusTab(Number(jump.dataset.jumpTabId));
      return;
    }
    const fold = e.target.closest('button[data-fold-key]');
    if (fold) {
      toggleFold(fold);
      return;
    }
    const groupRow = e.target.closest('.tab-group-row');
    if (groupRow) {
      const gcb = groupRow.querySelector('input[type="checkbox"]');
      if (e.target !== gcb) return;
      for (const t of tabsInGroupKey(groupRow.dataset.groupKey)) {
        if (gcb.checked) state.checked.add(t.id);
        else state.checked.delete(t.id);
      }
      state.userTouchedSelection = true;
      clearClosedResult();
      updateTabCounts();
      return;
    }
    const row = e.target.closest('.tab-row');
    if (!row) return;
    const cb = row.querySelector('input[type="checkbox"]');
    if (e.target !== cb) cb.checked = !cb.checked;
    const id = Number(row.dataset.tabId);
    // Shift-click ticks (or unticks) every visible row between the last one
    // clicked and this one, like a file list.
    const ids = e.shiftKey && state.lastTickedId != null ? visibleRangeIds(state.lastTickedId, id) : [id];
    for (const tid of ids) {
      if (cb.checked) state.checked.add(tid);
      else state.checked.delete(tid);
    }
    state.lastTickedId = id;
    state.userTouchedSelection = true;
    clearClosedResult();
    updateTabCounts();
  });
  // Shift-click would also select the row's text; the range tick replaces that.
  els.tabList.addEventListener('mousedown', (e) => {
    if (e.shiftKey && e.target.closest('.tab-row')) e.preventDefault();
  });
  // Left and Right fold and open a group, like a tree.
  els.tabList.addEventListener('keydown', (e) => {
    const fold = e.target.closest && e.target.closest('button[data-fold-key]');
    if (!fold || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    toggleFold(fold, e.key === 'ArrowLeft');
  });
  els.selectAll.addEventListener('click', () => {
    state.userTouchedSelection = true;
    clearClosedResult();
    const shownTabs = selectScope();
    if (els.selectAll.dataset.mode === 'clear') shownTabs.forEach((t) => state.checked.delete(t.id));
    else shownTabs.forEach((t) => state.checked.add(t.id));
    renderTabs();
  });
  els.tabsFold.addEventListener('click', () => setListFolded(!state.listFolded));
  els.tabsShowAll.addEventListener('click', () => {
    clearClosedResult();
    setListFolded(false);
    els.tabsFold.focus();
  });
  els.tabFind.addEventListener('input', () => renderTabs());
  els.tabFind.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || state.running || !els.tabFind.value) return;
    e.preventDefault();
    e.stopPropagation();
    els.tabFind.value = '';
    renderTabs();
  });
  els.useObsidian.addEventListener('change', async () => {
    const on = els.useObsidian.checked;
    const patch = { obsidian: on };
    if (!on && state.settings.closeExport === 'obsidian') patch.closeExport = 'copy';
    await saveSettings(patch);
    renderSettingsForm();
  });
  els.useZotero.addEventListener('change', async () => {
    if (!els.useZotero.checked) {
      await saveSettings({ zotero: false });
      renderSettingsForm();
      return;
    }
    const asked = requestOrigins([ZOTERO_PERMISSION]); // before any await, so Chrome can show its prompt
    const ok = await asked;
    await refreshGrantedOrigins();
    if (!ok) {
      els.useZotero.checked = false;
      toast("Chrome didn't allow Sieve to reach Zotero, so the button stays off.");
      return;
    }
    await saveSettings({ zotero: true });
    renderSettingsForm();
  });
  els.zoteroBtn.addEventListener('click', sendNoteToZotero);
  els.useArchive.addEventListener('change', async () => {
    if (!els.useArchive.checked) {
      await saveSettings({ archive: false });
      if (!hasAllSites()) await chrome.permissions.remove({ origins: ARCHIVE_ORIGINS }).catch(() => false);
      await refreshGrantedOrigins();
      renderSettingsForm();
      return;
    }
    const asked = requestOrigins(ARCHIVE_ORIGINS); // before any await, so Chrome can show its prompt
    const ok = await asked;
    await refreshGrantedOrigins();
    if (!ok) {
      els.useArchive.checked = false;
      toast("Chrome didn't allow Sieve to reach the Wayback Machine, so the button stays off.");
      return;
    }
    await saveSettings({ archive: true });
    renderSettingsForm();
  });
  els.archiveBtn.addEventListener('click', archiveSources);
  els.paperLookup.addEventListener('change', async () => {
    if (!els.paperLookup.checked) {
      await saveSettings({ paperLookup: false });
      // Give the access back too, unless it is part of "all sites".
      if (!hasAllSites()) await chrome.permissions.remove({ origins: PAPER_ORIGINS }).catch(() => false);
      await refreshGrantedOrigins();
      return;
    }
    const asked = requestOrigins(PAPER_ORIGINS); // before any await, so Chrome can show its prompt
    const ok = await asked;
    await refreshGrantedOrigins();
    if (!ok) {
      els.paperLookup.checked = false;
      toast("Chrome didn't allow it, so paper lookups stay off.");
      return;
    }
    await saveSettings({ paperLookup: true });
  });
  els.showPinned.addEventListener('change', async () => {
    await saveSettings({ showPinned: els.showPinned.checked });
    await refreshTabs();
  });

  // Tray section
  els.trayList.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-tray-id]');
    if (!btn) return;
    const id = Number(btn.dataset.trayId);
    await saveTray(state.tray.filter((t) => t.id !== id));
    renderTray();
  });
  els.clearTray.addEventListener('click', async () => {
    await saveTray([]);
    renderTray();
    setStatus('All saved quotes deleted.');
  });

  // Mode selector and run
  document.querySelectorAll('input[name="outputMode"]').forEach((r) => {
    r.addEventListener('change', async () => {
      if (r.checked) {
        await saveSettings({ outputMode: r.value });
        updateRunControls();
        renderConnection();
      }
    });
  });
  els.runBtn.addEventListener('click', () => {
    if (state.running) stopRun();
    else if (noAiForMode(state.settings.outputMode)) openSettings(els.runBtn);
    else runSieve();
  });
  els.moreToggle.addEventListener('click', () => setMoreOpen(!state.moreOpen));
  els.sessionFind.addEventListener('input', () => renderArchive());
  els.sessionFind.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !els.sessionFind.value) return;
    e.preventDefault();
    e.stopPropagation();
    els.sessionFind.value = '';
    renderArchive();
  });
  els.noticeAction.addEventListener('click', async () => {
    if (state.notice && state.notice.action === 'grant-all') {
      const ok = await chrome.permissions.request({ origins: [ALL_SITES] }).catch(() => false);
      await refreshGrantedOrigins();
      if (!ok) { setStatus('Permission was not given. Sieve can still list links and titles.', ''); return; }
      state.notice = null;
      renderOutput();
      runSieve();
      return;
    }
    if (state.notice && state.notice.action === 'undo-close') {
      const session = state.sessions.find((s) => s.id === state.lastClosed);
      state.notice = null;
      state.resultClosed = false; // the note on screen is for these tabs again
      renderOutput();
      state.lastClosed = null;
      if (session) {
        const opened = await restoreSession(session);
        setStatus(`Reopened ${plural(opened, 'tab')}. The note stays in Closed tabs.`, 'ok');
      } else {
        setStatus('That session was deleted, so there is nothing to reopen.');
      }
      return;
    }
    if (!state.notice || state.notice.action !== 'use-dump') return;
    await saveSettings({ outputMode: 'dump' });
    document.querySelectorAll('input[name="outputMode"]').forEach((r) => { r.checked = r.value === 'dump'; });
    renderConnection();
    state.notice = null;
    renderOutput();
    updateRunControls();
    els.runBtn.focus();
  });

  // Export bar: inline confirmations, no popups
  els.copyBtn.addEventListener('click', async () => {
    const ok = await copyBrief(buildExportMarkdown());
    flashButton(els.copyBtn, ok ? 'Copied \u2713' : 'Copy failed', ok);
  });
  els.pdfBtn.addEventListener('click', () => {
    const ok = saveBriefPdf(buildExportMarkdown(), exportFilename());
    flashButton(els.pdfBtn, ok ? 'Opened \u2713' : 'Blocked', ok);
  });
  els.downloadBtn.addEventListener('click', () => {
    downloadMarkdown(buildExportMarkdown(), exportFilename());
    flashButton(els.downloadBtn, 'Saved \u2713');
  });
  els.obsidianBtn.addEventListener('click', async () => {
    await sendToObsidian(buildExportMarkdown(), state.result.meta?.title);
    flashButton(els.obsidianBtn, 'Sent \u2713');
  });
  els.closeTabsBtn.addEventListener('click', saveNoteAndClose);

  // Archive
  els.archiveList.addEventListener('keydown', (e) => {
    const t = e.target.closest('.archive-title[data-archive-action]');
    if (!t || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    handleArchiveAction('view', Number(t.dataset.sessionId), t);
  });
  els.archiveList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-archive-action]');
    if (!btn) return;
    handleArchiveAction(btn.dataset.archiveAction, Number(btn.dataset.sessionId), btn);
  });

  // Settings form
  document.querySelectorAll('input[name="provider"]').forEach((r) => {
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      await saveSettings({ provider: r.value, noAi: false });
      state.connection = 'checking';
      state.notice = null;
      renderSettingsForm();
      renderOutput();
      updateRunControls();
      if (r.value === 'builtin') checkBuiltin();
      else checkConnection();
    });
  });
  document.querySelectorAll('[data-setting]').forEach((el) => {
    el.addEventListener('change', async () => {
      const key = el.dataset.setting;
      const value = readSettingValue(el);
      await saveSettings({ [key]: value });
      if (el.type === 'number') el.value = value;
      if (key === 'theme') applyTheme();
      if (key === 'ollamaUrl' || key === 'openaiBaseUrl' || key === 'openaiModel' || key === 'openaiApiKey') checkConnection();
      updateRunControls();
    });
  });
  els.refreshServerModels.addEventListener('click', checkServerFromClick);
  document.querySelectorAll('[data-server-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = SERVER_PRESETS[btn.dataset.serverPreset];
      if (!preset) return;
      const changed = normalizeBase(state.settings.openaiBaseUrl).toLowerCase() !== preset.url;
      // Saved in memory first, so the OK is asked for inside this click.
      Object.assign(state.settings, changed ? { openaiBaseUrl: preset.url, openaiModel: '' } : {});
      document.querySelector('input[data-setting="openaiBaseUrl"]').value = preset.url;
      els.openaiModelInput.value = state.settings.openaiModel;
      checkServerFromClick();
      if (changed) saveSettings({});
    });
  });
  els.refreshModels.addEventListener('click', () => {
    // Ask in the same click, before anything is awaited.
    const o = customOllamaOrigin();
    const ask = o && !isOriginCovered(o) ? requestOrigins([o]) : null;
    if (!ask) { refreshOllamaModels(); return; }
    ask.then(async () => {
      await refreshGrantedOrigins();
      refreshOllamaModels();
    });
  });
  els.welcomeStart.addEventListener('click', finishWelcome);
  els.showWelcome.addEventListener('click', () => {
    state.howItWorksDone = false;
    storageSet({ howItWorksDone: false }).catch(() => {});
    closeDrawer({ restoreFocus: false });
    showWelcome();
  });
  els.hideHowItWorks.addEventListener('click', () => {
    markHowItWorksDone();
    renderOutput();
    els.runBtn.focus();
  });
  els.checkBuiltin.addEventListener('click', checkBuiltin);
  els.prepareBuiltin.addEventListener('click', prepareBuiltin);

  // About
  els.openAbout.addEventListener('click', openAboutModal);
  els.closeAbout.addEventListener('click', () => els.aboutModal.close());
  els.aboutModal.addEventListener('close', () => {
    if (aboutOpener && aboutOpener.isConnected) aboutOpener.focus();
    aboutOpener = null;
  });

  els.errorAction.addEventListener('click', () => openSettings(els.errorAction));
  els.promptMode.addEventListener('change', renderPromptEditor);
  els.promptSave.addEventListener('click', () => savePrompt().catch((err) => { els.promptState.textContent = err.message; }));
  els.promptReset.addEventListener('click', () => resetPrompt().catch((err) => { els.promptState.textContent = err.message; }));
  els.promptText.addEventListener('input', () => { els.promptState.textContent = 'Not saved'; });
}

function bindLiveListeners() {
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (tab.windowId !== state.windowId) return;
    if ('url' in info || 'title' in info || 'favIconUrl' in info || 'pinned' in info || 'discarded' in info || 'groupId' in info || 'vivExtData' in info || info.status === 'complete') {
      scheduleTabsRefresh();
    }
  });
  chrome.tabs.onRemoved.addListener((tabId, info) => {
    if (info.windowId !== state.windowId) return;
    state.checked.delete(tabId);
    scheduleTabsRefresh();
  });
  chrome.tabs.onCreated.addListener((tab) => { if (tab.windowId === state.windowId) scheduleTabsRefresh(); });
  if (chrome.tabGroups && chrome.tabGroups.onUpdated) {
    chrome.tabGroups.onUpdated.addListener((g) => { if (g.windowId === state.windowId) scheduleTabsRefresh(); });
    chrome.tabGroups.onRemoved.addListener((g) => { if (g.windowId === state.windowId) scheduleTabsRefresh(); });
  }
  chrome.tabs.onMoved.addListener((tabId, info) => { if (info.windowId === state.windowId) scheduleTabsRefresh(); });
  chrome.tabs.onAttached.addListener((tabId, info) => { if (info.newWindowId === state.windowId) scheduleTabsRefresh(); });
  chrome.tabs.onDetached.addListener((tabId, info) => {
    if (info.oldWindowId !== state.windowId) return;
    state.checked.delete(tabId);
    scheduleTabsRefresh();
  });
  chrome.tabs.onActivated.addListener((info) => {
    if (info.windowId !== state.windowId) return;
    if (!state.userTouchedSelection) state.checked.clear();
    scheduleTabsRefresh();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.sieveTray) {
      const prev = Array.isArray(changes.sieveTray.oldValue) ? changes.sieveTray.oldValue : [];
      const next = Array.isArray(changes.sieveTray.newValue) ? changes.sieveTray.newValue : [];
      const prevIds = new Set(prev.map((t) => t.id));
      const freshIds = next.filter((t) => !prevIds.has(t.id)).map((t) => t.id);
      state.tray = next;
      renderTray({ freshIds });
      if (freshIds.length) {
        flashPanel(els.trayPanel);
        toast(freshIds.length === 1 ? 'Quote saved. It goes into your next note.' : `${freshIds.length} quotes saved. They go into your next note.`);
      }
    }
    if (changes.closedSessions) {
      state.sessions = Array.isArray(changes.closedSessions.newValue) ? changes.closedSessions.newValue : [];
      renderArchive();
    }
  });
}

/* =========================================================================
   First-run welcome screen (works with zero setup)
   ========================================================================= */

const SERVER_CHOICE_DESC = 'llama.cpp, LM Studio, vLLM, OpenRouter, or anything else with an OpenAI-style API. You add the address next.';

const welcomeState = { ollama: 'checking', ollamaModels: 0, chrome: 'checking', server: '' };

// Looks for llama.cpp's llama-server and LM Studio at their usual addresses.
// Resolves to the SERVER_PRESETS key of the first one that answers, or ''.
// (LM Studio only answers here if "Enable CORS" is on in its server settings.)
async function detectServerForWelcome() {
  const keys = ['llamacpp', 'lmstudio'];
  const found = await Promise.all(keys.map(async (key) => {
    try {
      const res = await fetch(`${SERVER_PRESETS[key].url}/models`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  }));
  return keys[found.indexOf(true)] || '';
}

async function detectOllamaForWelcome() {
  const base = normalizeBase(state.settings.ollamaUrl) || DEFAULT_SETTINGS.ollamaUrl;
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { state: 'offline', models: 0 };
    const data = await res.json();
    const models = (data.models || []).length;
    return { state: models ? 'ready' : 'no-models', models };
  } catch {
    return { state: 'offline', models: 0 };
  }
}

function setStartOption(value, enabled, desc) {
  const input = document.querySelector(`input[name="startWith"][value="${value}"]`);
  if (!input) return;
  input.disabled = !enabled;
  const descEl = input.closest('.choice').querySelector('.choice-desc');
  if (desc) descEl.textContent = desc;
}

function renderWelcomeDetection() {
  const w = welcomeState;
  if (w.ollama === 'checking') setStartOption('ollama', true, 'Checking...');
  if (w.chrome === 'checking') setStartOption('builtin', true, 'Checking...');
  if (w.ollama === 'ready') setStartOption('ollama', true, 'Private. Runs on this computer. Found and ready.');
  else if (w.ollama === 'no-models') setStartOption('ollama', false, `Ollama is running but has no models. Install one with: ollama pull ${DEFAULT_SETTINGS.ollamaModel}`);
  else if (w.ollama === 'offline') setStartOption('ollama', false, 'Not found. Install it from ollama.com and run "ollama serve", then pick it in Settings.');

  if (w.chrome === 'available') setStartOption('builtin', true, 'Private. Runs inside Chrome on this device. Ready.');
  else if (w.chrome === 'downloadable' || w.chrome === 'downloading') setStartOption('builtin', true, 'Private. Runs inside Chrome on this device. Needs a one-time model download, which starts when you continue.');
  else if (w.chrome !== 'checking') setStartOption('builtin', false, 'Not available in this browser or on this device.');

  if (w.server) {
    const p = SERVER_PRESETS[w.server];
    setStartOption('openai', true, `Found ${p.name} at ${hostOf(p.url)}. Runs on this computer.`);
  }

  if (w.ollama !== 'checking' && w.chrome !== 'checking') {
    const current = document.querySelector('input[name="startWith"]:checked');
    if (!current || current.disabled) {
      const pick = w.ollama === 'ready' ? 'ollama' : (w.server ? 'openai' : (w.chrome === 'available' ? 'builtin' : 'none'));
      document.querySelector(`input[name="startWith"][value="${pick}"]`).checked = true;
    }
    const anyAi = w.ollama === 'ready' || Boolean(w.server) || ['available', 'downloadable', 'downloading'].includes(w.chrome);
    els.welcomeHint.textContent = anyAi
      ? 'Everything stays on this device unless you point Sieve at a server somewhere else.'
      : 'No AI was found, and that is fine: Links & Quotes Only works right away. You can add AI later in Settings.';
    els.welcomeStart.disabled = false;
  }
}

async function showWelcome() {
  welcomeState.ollama = 'checking';
  welcomeState.chrome = 'checking';
  welcomeState.server = '';
  setStartOption('openai', true, SERVER_CHOICE_DESC);
  els.welcomeStart.disabled = true;
  document.querySelectorAll('input[name="startWith"]').forEach((r) => { r.checked = false; r.disabled = false; });
  els.welcome.hidden = false;
  els.app.inert = true;
  renderWelcomeDetection();
  els.welcomeStart.focus();
  const [ollama, chrome, server] = await Promise.all([detectOllamaForWelcome(), builtinAvailability(), detectServerForWelcome()]);
  welcomeState.ollama = ollama.state;
  welcomeState.ollamaModels = ollama.models;
  welcomeState.chrome = chrome;
  welcomeState.server = server;
  renderWelcomeDetection();
}

async function finishWelcome() {
  const choice = (document.querySelector('input[name="startWith"]:checked') || {}).value || 'none';
  // Start Chrome's model download inside the click, before any await.
  if (choice === 'builtin' && welcomeState.chrome !== 'available') {
    createBuiltinSession('You are a helpful assistant.', null, null)
      .then(({ session }) => session.destroy())
      .catch((err) => console.warn('[Sieve] Model download did not start:', err));
  }
  const patch = {
    ollama: { provider: 'ollama', outputMode: 'synthesis', noAi: false },
    builtin: { provider: 'builtin', outputMode: 'synthesis', noAi: false },
    openai: { provider: 'openai', outputMode: 'synthesis', noAi: false },
    none: { outputMode: 'dump', noAi: true }
  }[choice];
  const found = choice === 'openai' && welcomeState.server ? SERVER_PRESETS[welcomeState.server] : null;
  if (found && normalizeBase(state.settings.openaiBaseUrl).toLowerCase() !== found.url) {
    Object.assign(patch, { openaiBaseUrl: found.url, openaiModel: '' });
  }
  await saveSettings(patch);
  await chrome.storage.local.set({ onboardingDone: true });
  els.welcome.hidden = true;
  els.app.inert = false;
  renderSettingsForm();
  updateRunControls();
  state.connection = 'checking';
  renderConnection();
  checkConnection();
  if (choice === 'openai') openSettings(els.openSettings);
}

/* =========================================================================
   Init
   ========================================================================= */

function cacheElements() {
  [
    'runDock', 'connPill', 'connText', 'openSettings', 'openSessions', 'sessionsCount', 'scroll',
    'tabsPanel', 'tabsCount', 'selectAll', 'tabsFold', 'tabsFoldMark', 'tabsBody', 'tabsSummary', 'tabsSummaryText', 'tabsShowAll',
    'tabFind', 'tabFindWrap', 'tabsNoMatch', 'showPinned', 'paperLookup', 'useZotero', 'zoteroBtn', 'useArchive', 'archiveBtn', 'tabList', 'tabsEmpty',
    'trayPanel', 'trayCount', 'clearTray', 'trayList', 'trayEmpty',
    'formatDesc', 'runBtn', 'workload', 'statusDot', 'statusText', 'progress', 'progressFill',
    'notesPanel', 'notesCount', 'notesList', 'output', 'emptyState', 'hideHowItWorks', 'noticeBox', 'noticeText', 'noticeAction',
    'errorBox', 'errorWrap', 'errorAction', 'statusBlock', 'app', 'markdown', 'sourcesList', 'archiveList', 'archiveEmpty',
    'moreToggle', 'morePanel', 'moreMark', 'sessionFind', 'sessionFindWrap', 'archiveNoMatch',
    'exportBar', 'exportRow', 'copyBtn', 'pdfBtn', 'downloadBtn', 'obsidianBtn', 'useObsidian', 'obsidianFields', 'closeTabsBtn', 'closeTabsLabel',
    'welcome', 'welcomeStart', 'welcomeHint', 'showWelcome',
    'scrim', 'settingsDrawer', 'sessionsDrawer', 'ollamaModelSelect', 'refreshModels', 'ollamaStatus',
    'openaiModelInput', 'openaiModelList', 'refreshServerModels', 'serverStatus',
    'checkBuiltin', 'prepareBuiltin', 'builtinStatus',
    'promptMode', 'promptText', 'promptSave', 'promptReset', 'promptState',
    'openAbout', 'aboutModal', 'aboutVersion', 'closeAbout',
    'toast'
  ].forEach((id) => {
    els[id] = $(id);
    if (!els[id]) console.warn('[Sieve] Missing element:', id);
  });
}

async function init() {
  cacheElements();
  bindEvents();
  await loadState();
  await refreshGrantedOrigins();
  chrome.permissions.onAdded.addListener(refreshGrantedOrigins);
  chrome.permissions.onRemoved.addListener(refreshGrantedOrigins);
  const win = await chrome.windows.getCurrent();
  state.windowId = win.id;
  applyTheme();
  renderSettingsForm();
  updateProviderLine();
  renderPromptEditor();
  setMoreOpen(state.moreOpen, { save: false });
  updateRunControls();
  await refreshTabs({ initial: true });
  applyListFold();
  renderTray();
  renderArchive();
  renderOutput();
  bindLiveListeners();
  // The main button stays at the bottom of the panel while the tab list is
  // long; give it a rule on top only while it floats over the list.
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      els.runDock.classList.toggle('is-stuck', entry.intersectionRatio < 1);
    }, { root: els.scroll, threshold: [1] }).observe(els.runDock);
  }
  if (state.result.markdown) setStatus('Showing your last result.', '');
  renderConnection();
  checkConnection();
  const { onboardingDone } = await chrome.storage.local.get('onboardingDone');
  if (!onboardingDone) showWelcome();
}

init().catch((err) => {
  console.error('[Sieve] Failed to start:', err);
  const box = document.getElementById('errorBox');
  const wrap = document.getElementById('errorWrap');
  if (wrap) wrap.hidden = false;
  if (box) {
    box.hidden = false;
    box.textContent = `Sieve failed to start: ${err && err.message ? err.message : err}`;
  }
});
