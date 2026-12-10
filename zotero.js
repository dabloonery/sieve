// Zotero bridge: sends items to the Zotero desktop app on this computer.
//
// Self-contained on purpose (no imports, nothing Sieve-specific), so other
// dabloonery extensions can copy this file as is. Easement uses the same file
// to save citations as Zotero "Statute" items.
//
// How it works: Zotero 7 runs a small server on http://127.0.0.1:23119 for its
// own browser connector. Its /connector/import endpoint takes RIS text and
// imports it into the collection that is selected in Zotero, the same way
// File > Import does. Zotero turns away requests from web pages unless they
// carry the X-Zotero-Connector-API-Version header, which a page can't send
// without a CORS preflight Zotero doesn't answer. An extension with host
// access to 127.0.0.1:23119 can, so the caller needs that host permission
// (ZOTERO_PERMISSION) before sendToZotero works.
//
// When Zotero isn't open, sendToZotero throws an error with code
// 'ZOTERO_OFFLINE'. The usual fallback is downloadRis(): Zotero, Mendeley,
// EndNote and most reference managers open a .ris file.
//
// An item is a plain object. Every field is optional except title:
//   type       'journalArticle' | 'conferencePaper' | 'preprint' | 'webpage' | 'statute' | 'report' | 'book' | ...
//              (a Zotero item type; unknown types are sent as generic)
//   title      string
//   authors    ['Ada Lovelace', { family: 'Turing', given: 'Alan' }, { name: 'City of Albuquerque' }]
//   date       'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'
//   container  journal, conference, website or code name (RIS T2)
//   volume, issue, pages ('436-444'), publisher, place
//   doi, url, abstract, language
//   accessed   'YYYY-MM-DD' (defaults to today for web pages)
//   tags       ['sieve', ...]
//   notes      plain text, added as a Zotero note
//   fields     [['TAG', 'value'], ...] extra raw RIS lines, for fields this
//              list doesn't name (for a statute: [['CY', 'Albuquerque, NM']])

export const ZOTERO_URL = 'http://127.0.0.1:23119';
export const ZOTERO_PERMISSION = 'http://127.0.0.1:23119/*';
const CONNECTOR_API_VERSION = '3';

const RIS_TYPES = {
  journalArticle: 'JOUR',
  conferencePaper: 'CONF',
  preprint: 'JOUR',
  webpage: 'ELEC',
  blogPost: 'BLOG',
  newspaperArticle: 'NEWS',
  magazineArticle: 'MGZN',
  report: 'RPRT',
  book: 'BOOK',
  bookSection: 'CHAP',
  thesis: 'THES',
  statute: 'STAT',
  bill: 'BILL',
  case: 'CASE',
  dataset: 'DATA',
  manuscript: 'MANSCPT'
};

const PARTICLES = /^(van|von|der|den|de|del|della|di|da|du|la|le|dos|das|bin|al|ter|ten)$/i;

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// 'Ada King Lovelace' -> 'Lovelace, Ada King'; keeps 'van der' with the family name.
function risName(author) {
  if (!author) return '';
  if (typeof author === 'object') {
    if (author.family) return author.given ? `${clean(author.family)}, ${clean(author.given)}` : clean(author.family);
    return clean(author.name);
  }
  const parts = clean(author).split(' ').filter(Boolean);
  if (parts.length < 2) return parts[0] || '';
  let i = parts.length - 1;
  while (i > 1 && PARTICLES.test(parts[i - 1])) i -= 1;
  return `${parts.slice(i).join(' ')}, ${parts.slice(0, i).join(' ')}`;
}

// RIS dates are YYYY/MM/DD/ (parts may be empty).
function risDate(value) {
  const m = clean(value).match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/);
  if (!m) return '';
  return `${m[1]}/${m[2] || ''}/${m[3] || ''}/`;
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// One item as RIS lines. Line breaks inside values would end the field, so
// every value is kept on one line.
function itemToRis(item) {
  const lines = [];
  const add = (tag, value) => {
    const v = clean(value);
    if (v) lines.push(`${tag}  - ${v}`);
  };
  const type = item.type || 'webpage';
  add('TY', RIS_TYPES[type] || 'GEN');
  add('TI', item.title);
  for (const a of item.authors || []) add('AU', risName(a));
  const date = risDate(item.date);
  if (date) {
    add('PY', date.slice(0, 4));
    add('DA', date);
  }
  add('T2', item.container);
  add('VL', item.volume);
  add('IS', item.issue);
  const [start, end] = clean(item.pages).split(/[-–]/);
  add('SP', start);
  add('EP', end);
  add('PB', item.publisher);
  add('CY', item.place);
  add('DO', item.doi);
  add('UR', item.url);
  add('LA', item.language);
  add('AB', item.abstract);
  const accessed = item.accessed || (type === 'webpage' && item.url ? today() : '');
  if (accessed) add('Y2', risDate(accessed));
  for (const t of item.tags || []) add('KW', t);
  if (item.notes) add('N1', item.notes);
  for (const [tag, value] of item.fields || []) if (/^[A-Z][A-Z0-9]$/.test(tag)) add(tag, value);
  lines.push('ER  - ');
  return lines.join('\r\n');
}

export function toRis(items) {
  return items.filter((it) => it && clean(it.title)).map(itemToRis).join('\r\n\r\n') + '\r\n';
}

function zoteroError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// True when the Zotero app is open and its connector server answers.
export async function isZoteroRunning({ timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(`${ZOTERO_URL}/connector/ping`, {
      headers: { 'X-Zotero-Connector-API-Version': CONNECTOR_API_VERSION },
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Imports the items into the collection selected in Zotero. Resolves to the
// number of items Zotero made. Throws with err.code 'ZOTERO_OFFLINE' (not
// open, or no access to 127.0.0.1:23119), 'ZOTERO_READONLY' (the selected
// library can't be edited), or 'ZOTERO_ERROR'.
export async function sendToZotero(items, { timeoutMs = 15000 } = {}) {
  const ris = toRis(items);
  if (!ris.trim()) return 0;
  const session = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/-/g, '');
  let res;
  try {
    res = await fetch(`${ZOTERO_URL}/connector/import?session=${session}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-research-info-systems', 'X-Zotero-Connector-API-Version': CONNECTOR_API_VERSION },
      body: ris,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw zoteroError('ZOTERO_OFFLINE', "Zotero isn't open on this computer.");
  }
  if (res.status === 201) {
    const made = await res.json().catch(() => null);
    return Array.isArray(made) ? made.length : items.length;
  }
  if (res.status === 500) {
    const body = await res.json().catch(() => ({}));
    if (body && body.libraryEditable === false) throw zoteroError('ZOTERO_READONLY', "The library selected in Zotero can't be edited.");
  }
  throw zoteroError('ZOTERO_ERROR', `Zotero didn't take the items (HTTP ${res.status}).`);
}

// Saves the items as a .ris file, for when Zotero isn't open.
export function downloadRis(items, filename = 'references.ris') {
  const blob = new Blob([toRis(items)], { type: 'application/x-research-info-systems' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.ris') ? filename : `${filename}.ris`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
