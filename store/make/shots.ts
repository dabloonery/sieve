// Drives the real Sieve panel for the store screenshots (make.sh runs this). The panel is opened as a tab next to the
// made-up pages, so it lists them as it would from the side panel, and each step is captured at the side panel's
// width. Not a test: it stops at the first problem.
// deno-lint-ignore-file no-explicit-any
import { connect } from "./cdp.ts";

const OUT = Deno.env.get("OUT")!;
const PANEL = { width: 400, height: 580 };
// Wide enough that all four kinds of note show whole above the big button (at 400 the picked one is cut off).
const PANEL_WIDE = { width: 424, height: 615 };
const PAGE = { width: 750, height: 580 };
const pages: any[] = JSON.parse(await Deno.readTextFile(new URL("../demo/pages.json", import.meta.url)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const c = await connect(9224);
const extId = (await c.send("Extensions.loadUnpacked", { path: Deno.env.get("EXT") })).id;

async function open(url: string, size = PAGE) {
  const { targetId } = await c.send("Target.createTarget", { url });
  const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true });
  await c.send("Page.enable", {}, sessionId);
  await c.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: false }, sessionId);
  const evaluate = async (expr: string) => {
    const r = await c.send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expr: string, ms = 20000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { if (await evaluate(expr)) return; } catch { /* still loading */ }
      await wait(250);
    }
    const why = await evaluate(`return [document.querySelector('#statusText')?.textContent, document.querySelector('#errorBox')?.textContent, document.querySelector('#noticeText')?.textContent, document.querySelector('#runBtn')?.textContent].join(' | ')`).catch(() => "");
    throw new Error(`timed out: ${expr}\n  panel says: ${why}`);
  };
  const shot = async (name: string) => {
    // A tab in the background may never paint a frame, so bring it forward first.
    await c.send("Page.bringToFront", {}, sessionId);
    await wait(500);
    // The store pictures name no AI brand (dabloonery's pick, 2026-12-26), so the header's connection pill is left out of
    // them. The warning is for a name anywhere else in view: look at that picture before using it.
    const names = await evaluate(`
      const pill = document.querySelector('#connPill');
      if (!pill) return [];
      pill.style.display = 'none';
      const seen = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (!/ollama|llama|lm studio|qwen|openai|chatgpt|claude|gemini/i.test(n.data) || !n.parentElement?.checkVisibility()) continue;
        const b = n.parentElement.getBoundingClientRect();
        if (b.width && b.bottom > 0 && b.top < innerHeight && b.right > 0 && b.left < innerWidth) seen.push(n.data.trim());
      }
      return seen;`);
    if (names.length) console.warn(`LOOK at raw/${name}.png, an AI name may show: ${names.join(" | ")}`);
    const { data } = await c.send("Page.captureScreenshot", { format: "png" }, sessionId);
    await Deno.writeFile(`${OUT}/${name}.png`, Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0)));
    console.log(`raw/${name}.png`);
  };
  const resize = (size: typeof PANEL) => c.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: false }, sessionId);
  const front = () => c.send("Page.bringToFront", {}, sessionId);
  const media = (scheme: string) => c.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] }, sessionId);
  return { targetId, sessionId, evaluate, until, shot, resize, front, media };
}

// The tabs, in the order the art draws them.
const tab: Record<string, any> = {};
for (const p of pages) tab[p.host] = await open(`http://${p.host}${p.path}`);
for (const p of pages) await tab[p.host].until(`return document.readyState === 'complete'`);

// Seeds Sieve's storage from an extension page, so the panel starts set up.
const day = (d: string) => new Date(`2026-11-${d}`).toISOString();
const trip = pages.slice(0, 5);
const research = pages.slice(6, 9);
const seed = {
  onboardingDone: true,
  howItWorksDone: true,
  multiTabTipShown: true,
  settings: { provider: "ollama", ollamaUrl: "http://127.0.0.1:8080", ollamaModel: "qwen3:4b-instruct-2507", theme: "dark", outputMode: "dump" },
  sieveTray: [
    { id: 1, text: "Free walking tours leave from Largo do Chafariz de Dentro at 10:00 and 15:00.", title: trip[0].title, url: `http://${trip[0].host}${trip[0].path}`, timestamp: day("21T09:12:00") },
    { id: 2, text: "With a Viva Viagem card loaded with zapping credit it is €1.85.", title: trip[1].title, url: `http://${trip[1].host}${trip[1].path}`, timestamp: day("21T09:20:00") },
  ],
  closedSessions: [
    { id: 2, date: day("18T16:40:00"), title: "Heat pump running costs in cold climates + 2 more", mode: "claims", markdownBrief: "# Heat pumps", tabs: ["Heat pumps in existing homes: field trial", "Cold-climate heat pump running costs", "Do heat pumps work below -15 °C?"].map((title, n) => ({ title, url: `http://energyagency.example/${n + 1}` })) },
    { id: 1, date: day("16T11:05:00"), title: "Graduate travel grant: call for applications + 2 more", mode: "actions", markdownBrief: "# Grant", tabs: ["Graduate travel grant: call for applications", "Conference travel budget form", "Visa letter request"].map((title, n) => ({ title, url: `http://grants.example/${n + 1}` })) },
  ],
};
let panel = await open(`chrome-extension://${extId}/sidepanel.html`, PANEL);
await panel.media("dark");
await panel.until(`return !!window.chrome?.storage`);
await panel.evaluate(`
  await chrome.storage.local.clear();
  await chrome.storage.local.set(${JSON.stringify(seed)});
  const all = await chrome.tabs.query({});
  const ids = (hosts) => all.filter((t) => hosts.some((h) => t.url.includes('//' + h + '/'))).map((t) => t.id);
  const g1 = await chrome.tabs.group({ tabIds: ids(${JSON.stringify(trip.map((p) => p.host))}) });
  await chrome.tabGroups.update(g1, { title: 'Lisbon trip', color: 'orange' });
  const g2 = await chrome.tabs.group({ tabIds: ids(${JSON.stringify(research.map((p) => p.host))}) });
  await chrome.tabGroups.update(g2, { title: 'Nap lit review', color: 'blue' });
  location.reload();`).catch(() => {});
await wait(1500);
await panel.until(`return document.querySelectorAll('#tabList input[type=checkbox]').length >= 8`);
const P = `
  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The list is redrawn after each click, so look again every time.
  const tick = async (titles) => {
    for (let n = 0; n < 30; n++) {
      const boxes = [...document.querySelectorAll('#tabList input[data-tab-id]')];
      const wrong = boxes.find((b) => b.checked !== titles.some((t) => (b.closest('.tab-row')?.title || '').startsWith(t)));
      if (!wrong) return;
      wrong.click(); await sleep(150);
    }
    throw new Error('could not tick the tabs');
  };
  const ticked = () => [...document.querySelectorAll('#tabList input[data-tab-id]')].map((b) => (b.checked ? '[x] ' : '[ ] ') + (b.closest('.tab-row')?.title || '?').split('\\n')[0]).join(' / ');
  const run = async (mode, n) => {
    document.querySelector('input[name=outputMode][value=' + mode + ']').click(); await sleep(300);
    const on = document.querySelectorAll('#tabList input[data-tab-id]:checked').length;
    if (on !== n || $('#runBtn').disabled) throw new Error('ticked ' + on + ' of ' + n + ', run ' + ($('#runBtn').disabled ? 'off' : 'on') + ': ' + ticked());
    $('#runBtn').click();
  };
`;

// A. Compare on the three research tabs, from local AI (the replayed qwen3:4b answer), written with
//    "write the note, keep the tabs" under More options so the tabs stay for the next steps.
await panel.evaluate(`await chrome.storage.local.set({ sieveTray: [] }); await new Promise((r) => setTimeout(r, 300));`);
await tab["jsmr.example"].front();
await wait(800); // let the panel see the tab switch first: it clears an untouched selection
await panel.evaluate(`${P} await tick(${JSON.stringify(research.map((p) => p.title))}); await sleep(400); await tick(${JSON.stringify(research.map((p) => p.title))});
  await run('synthesis', 3);`);
await panel.until(`return document.querySelector('#markdown')?.textContent.includes('Where Sources Conflict') && !document.querySelector('#runBtn').disabled`, 60000);
await panel.evaluate(`const n = document.querySelector('#notesPanel'); if (n) n.open = false; document.querySelector('#output').scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 300));`);
await tab["jsmr.example"].shot("page-journal");
await panel.shot("panel-compare");

// B. The same note as the clean page the PDF button opens, with the light theme, and the export row.
await panel.evaluate(`const s = (await chrome.storage.local.get('settings')).settings; await chrome.storage.local.set({ settings: { ...s, theme: 'light' } }); await new Promise((r) => setTimeout(r, 500));`);
await panel.media("light");
const before = new Set((await c.send("Target.getTargets")).targetInfos.map((t: any) => t.targetId));
await panel.evaluate(`document.querySelector('#pdfBtn').click();`);
await wait(1500);
const printTarget = (await c.send("Target.getTargets")).targetInfos.find((t: any) => !before.has(t.targetId) && t.type === "page");
if (!printTarget) throw new Error("the PDF page didn't open");
{
  const { sessionId } = await c.send("Target.attachToTarget", { targetId: printTarget.targetId, flatten: true });
  await c.send("Emulation.setDeviceMetricsOverride", { ...PAGE, deviceScaleFactor: 2, mobile: false }, sessionId);
  await wait(600);
  const { data } = await c.send("Page.captureScreenshot", { format: "png" }, sessionId);
  await Deno.writeFile(`${OUT}/page-print.png`, Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0)));
  console.log("raw/page-print.png");
  await c.send("Target.closeTarget", { targetId: printTarget.targetId });
}
await panel.evaluate(`const s = (await chrome.storage.local.get('settings')).settings; await chrome.storage.local.set({ settings: { ...s, theme: 'dark' } });`);
await panel.media("dark");
await panel.evaluate(`document.querySelector('#exportBar').scrollIntoView({ block: 'end' }); await new Promise((r) => setTimeout(r, 300));`);
await panel.shot("panel-export");

// C. A highlighted line on a page, kept as a quote (the Alt+S result is stored the way background.js stores it).
const report = pages[9];
const quote = await tab[report.host].evaluate(`
  const p = [...document.querySelectorAll('main p')].find((x) => /%|per cent|percent/.test(x.textContent)) || document.querySelectorAll('main p')[1];
  p.scrollIntoView({ block: 'center' });
  const r = document.createRange(); r.selectNodeContents(p); getSelection().removeAllRanges(); getSelection().addRange(r);
  return p.textContent.trim();`);
await tab[report.host].front();
await tab[report.host].shot("page-report");
await panel.evaluate(`
  await chrome.storage.local.set({ sieveTray: [
    { id: 11, text: ${JSON.stringify("Free walking tours leave from Largo do Chafariz de Dentro at 10:00 and 15:00.")}, title: ${JSON.stringify(trip[0].title)}, url: 'http://${trip[0].host}${trip[0].path}', timestamp: '${day("21T09:12:00")}' },
    { id: 12, text: ${JSON.stringify(quote)}, title: ${JSON.stringify(report.title)}, url: 'http://${report.host}${report.path}', timestamp: new Date().toISOString() } ] });
  await new Promise((r) => setTimeout(r, 800));
  const t = document.querySelector('#trayPanel'); t.hidden = false; t.scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 300));`);
await panel.until(`return document.querySelector('#toast').hidden`, 15000); // let the "quotes saved" toast go
await panel.shot("panel-quotes");

// D. The five trip tabs ticked, ready for the one button (Links & quotes, no AI), with the two quotes saved
//    from them. Then the button: the note is written, saved in Closed tabs, and the tabs close.
// Start from an empty note, as someone would on a new set of tabs.
await panel.evaluate(`await chrome.storage.local.remove('lastResult'); await chrome.storage.local.set({ sieveTray: ${JSON.stringify(seed.sieveTray)} }); location.reload();`).catch(() => {});
await wait(1500);
await panel.until(`return document.querySelectorAll('#tabList input[type=checkbox]').length >= 8`);
await panel.media("dark");
await tab["lisbon-guide.example"].front();
await wait(800);
await panel.evaluate(`${P} document.querySelector('input[name=outputMode][value=dump]').click(); await sleep(300);
  await tick(${JSON.stringify(trip.map((p) => p.title))}); await sleep(400); await tick(${JSON.stringify(trip.map((p) => p.title))});
  document.querySelector('#scroll')?.scrollTo(0, 0); await sleep(300);`);
await tab["lisbon-guide.example"].shot("page-lisbon");
await panel.resize(PANEL_WIDE);
await wait(300);
if (!await panel.evaluate(`const g = document.querySelector('.format-grid'); return g.scrollWidth <= g.clientWidth;`)) throw new Error("a kind of note is cut off: make PANEL_WIDE wider");
await panel.shot("panel-ready");
await panel.resize(PANEL);
await wait(300);
await panel.evaluate(`document.querySelector('#closeTabsBtn').click();`);
await panel.until(`return document.querySelector('#markdown')?.textContent.includes('Lisboa Card') && /Closed 5 tabs/.test(document.querySelector('#noticeText')?.textContent || '')`, 30000);
await wait(2500); // let the button's "saved & closed" flash pass
await panel.evaluate(`document.querySelector('#output').scrollIntoView({ block: 'start' }); await new Promise((r) => setTimeout(r, 300));`);
await panel.shot("panel-note");
// The drawer puts keyboard focus on its Close button; a mouse user wouldn't see that ring, so drop it for the picture.
await panel.evaluate(`${P} $('#openSessions').click(); await sleep(600); document.activeElement?.blur(); await sleep(200);`);
await panel.shot("panel-sessions");

await Deno.writeTextFile(`${OUT}/tabs.json`, JSON.stringify(pages.map((p) => ({ host: p.host, path: p.path, title: p.title, color: p.color, site: p.site })), null, 1));
c.close();
Deno.exit(0);
