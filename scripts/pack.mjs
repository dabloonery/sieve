// Builds dist/sieve-<version>.zip for the Chrome Web Store and Edge Add-ons, with only what the extension needs,
// checked first. Modeled on Tirekick's scripts/pack.mjs.
//   node scripts/pack.mjs     (or: deno run --allow-read --allow-write scripts/pack.mjs)
// No dependencies: it writes the zip itself (deflate, fixed timestamps, so the same files give the same zip).
// The store zip leaves out version_name, if one is set, so the store shows the plain version.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const problems = [];
const fail = (msg) => problems.push(msg);

// ---------- what ships ----------
const SHIP = ["manifest.json", "LICENSE", "NOTICE", "background.js", "sidepanel.html", "sidepanel.css", "sidepanel.js", "zotero.js", "icons", "fonts"];
const files = [];
const walk = (rel) => {
  const full = path.join(ROOT, rel);
  if (fs.statSync(full).isDirectory()) for (const n of fs.readdirSync(full).sort()) walk(path.posix.join(rel, n));
  else if (!/(^|\/)(\.DS_Store|Thumbs\.db)$/.test(rel)) files.push(rel);
};
for (const s of SHIP) fs.existsSync(path.join(ROOT, s)) ? walk(s) : fail(`missing: ${s}`);

// ---------- checks ----------
const manifest = JSON.parse(read("manifest.json"));
if (manifest.version_name && !manifest.version_name.startsWith(manifest.version)) fail(`version_name ${manifest.version_name} doesn't start with the version ${manifest.version}`);
if (manifest.name.length > 75) fail(`the name is ${manifest.name.length} characters; the Chrome Web Store allows 75`);
if (manifest.description.length > 132) fail(`the description is ${manifest.description.length} characters; the Chrome Web Store allows 132`);
for (const f of Object.values(manifest.icons || {})) if (!files.includes(f)) fail(`icon not found: ${f}`);
for (const f of [manifest.background?.service_worker, manifest.side_panel?.default_path]) if (f && !files.includes(f)) fail(`not found: ${f}`);
for (const f of Object.values(manifest.action?.default_icon || {})) if (!files.includes(f)) fail(`toolbar icon not found: ${f}`);
for (const cs of manifest.content_scripts || []) for (const f of [...(cs.js || []), ...(cs.css || [])]) if (!files.includes(f)) fail(`content script not found: ${f}`);
// every script and stylesheet an extension page loads
for (const html of files.filter((f) => f.endsWith(".html"))) {
  for (const [, src] of read(html).matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)) {
    if (/^https?:/.test(src)) { fail(`${html} loads ${src} from the network`); continue; }
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(html), src));
    if (!files.includes(target)) fail(`${html} loads ${src}, which isn't there`);
  }
}
// Remote code: the store asks, and the answer is no (STORE_SUBMISSION.md). Keep it that way.
if (!/script-src 'self'/.test(manifest.content_security_policy?.extension_pages || "")) fail("the content security policy must stay script-src 'self'");
for (const f of files.filter((x) => /\.(js|html)$/.test(x))) {
  const src = read(f);
  if (/\beval\(|new Function\(|<script[^>]+src="https?:/.test(src)) fail(`${f} has eval or a remote script`);
}
// The paid tier is gone in 1.0 (no license checks, nothing sent to a payment provider).
for (const f of files.filter((x) => x.endsWith(".js"))) if (/polar\.sh|PRO_ENABLED|license-keys/i.test(read(f))) fail(`${f} still has payment code`);
if (files.some((f) => /\.map$|^tests\/|node_modules|\.test\./.test(f))) fail("test or build files would ship");
const big = files.filter((f) => fs.statSync(path.join(ROOT, f)).size > 400 * 1024);
if (big.length) fail(`unusually large: ${big.join(", ")}`);
if (problems.length) {
  console.error(problems.map((p) => `  ✗ ${p}`).join("\n"));
  (globalThis.Deno ? Deno.exit : process.exit)(1);
}

// ---------- zip ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crcOf = zlib.crc32 ?? ((buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
});
const storeManifest = () => {
  const m = JSON.parse(read("manifest.json"));
  delete m.version_name;
  return Buffer.from(`${JSON.stringify(m, null, 2)}\n`, "utf8");
};
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const parts = [];
const central = [];
let offset = 0;
for (const name of files) {
  const data = name === "manifest.json" ? storeManifest() : fs.readFileSync(path.join(ROOT, name));
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const [method, body] = deflated.length < data.length ? [8, deflated] : [0, data];
  const nameBuf = Buffer.from(name, "utf8");
  const crc = crcOf(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // names are UTF-8
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(DOS_DATE, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  parts.push(local, nameBuf, body);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE((3 << 8) | 20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(0x0800, 8);
  entry.writeUInt16LE(method, 10);
  entry.writeUInt16LE(DOS_DATE, 14);
  entry.writeUInt32LE(crc, 16);
  entry.writeUInt32LE(body.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(nameBuf.length, 28);
  entry.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  entry.writeUInt32LE(offset, 42);
  central.push(entry, nameBuf);
  offset += local.length + nameBuf.length + body.length;
}
const centralBuf = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...parts, centralBuf, end]);
fs.mkdirSync(path.join(ROOT, "dist"), { recursive: true });
const out = path.join(ROOT, "dist", `sieve-${manifest.version}.zip`);
fs.writeFileSync(out, zip);
console.log(`${files.length} files, ${(zip.length / 1024).toFixed(0)} KB → ${path.relative(ROOT, out)}`);
