// Drives headless Chrome over the DevTools protocol through the garden map.
// Prints one line per check, then any JS errors. Saves screenshots to <outdir>.
//
//   node tests/drive.mjs <outdir>

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = "file://" + join(root, "site", "index.html");
const out = process.argv[2] || tmpdir();
const PORT = 9341;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (label, ok, extra = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${extra !== "" ? "  " + extra : ""}`);
};

// The data file carries public fields only.

const data = readFileSync(join(root, "site", "gardens-data.js"), "utf8");
const leaks = [/@/, /\b\d{3}[-. ]?\d{3}[-. ]?\d{4}\b/, /ppm/i, /\b226\b/, /grant/i, /owned/i, /Gabe|Kayla|Denise|Kenneth|Becca|Jazmine/, /2295 Kirby|1834 Lytle/];
check("data: no contacts, soil, funding, volunteer names or private house numbers", leaks.every(re => !re.test(data)), leaks.filter(re => re.test(data)).join(" "));

const chrome = spawn("/usr/bin/google-chrome", [
  "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "garden-"))}`, "about:blank",
], { stdio: "ignore" });

let target;
for (let i = 0; i < 160 && !target; i++) {
  await sleep(250);
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find(t => t.type === "page"); } catch {}
}
if (!target) { console.log("chrome did not start"); process.exit(1); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => (ws.onopen = r));
let seq = 0;
const waiting = new Map();
const errors = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m.result || m.error); waiting.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push("console.error: " + m.params.args.map(a => a.value ?? a.description).join(" "));
};
const send = (method, params = {}) => new Promise(r => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const js = async expr => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) return `THREW ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`;
  return r.result?.value;
};
const shot = async name => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(out, name), Buffer.from(r.data, "base64"));
};
const go = async (query, wait = 6000) => {
  await send("Page.navigate", { url: page + query });
  await sleep(wait);
};
const pins = () => js("document.querySelectorAll('.leaflet-marker-icon .pin').length");
const dimPins = () => js("document.querySelectorAll('.leaflet-marker-icon .pin-wrap.dim').length");
const click = sel => js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const text = sel => js(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? null`);
const submit = (sel, field, value) => js(`(() => {
  const f = document.querySelector(${JSON.stringify(sel)});
  f.querySelector(${JSON.stringify(field)}).value = ${JSON.stringify(value)};
  f.requestSubmit();
  return true;
})()`);

await send("Page.enable");
await send("Runtime.enable");
await send("Browser.grantPermissions", { permissions: ["geolocation"] });
await send("Emulation.setGeolocationOverride", { latitude: 34.995, longitude: -85.28, accuracy: 30 });

// ── desktop ────────────────────────────────────────────────────

await send("Emulation.setDeviceMetricsOverride", { width: 1300, height: 900, deviceScaleFactor: 1, mobile: false });
await go("?reset", 9000);

const N = await js("GARDENS.length");
check("desk: every sheet site but the two held back", N === 35 && (await js("SITES.length")) === N, N);
check("desk: one pin per site", (await pins()) === N, await pins());
check("desk: no sideways scroll", await js("document.documentElement.scrollWidth <= innerWidth + 1"));
check("desk: ripe bar starts hidden", await js("document.querySelector('#ripeBar').hidden"));
check("desk: Cleveland site sits off the first view", !(await js("map.getBounds().contains([35.16245, -84.877312])")));
await shot("desk-home.png");

await click('[data-filter="forest"]');
const forests = await js("GARDENS.filter(s => s.kinds.includes('forest')).length");
check("desk: food forest filter", (await pins()) === forests, `${await pins()} of ${forests}`);
await click('[data-filter="all"]');

await js("markers['ella-community-library'].fire('click')");
await sleep(500);
check("desk: panel opens", (await text("#panel h2")) === "ELLA Community Library");
check("desk: brand card hides behind panel", await js("document.querySelector('#brand').hidden"));
check("desk: partner shown", (await text("#facts")).includes("Chattanooga Food Forest Coalition"));

await click('#facts [data-edit="access"]');
await click('#facts [data-access="open"]');
check("desk: access saved", (await text("#facts")).includes("Open to everyone"));
check("desk: open chip appears", await js("!!document.querySelector('[data-filter=\"open\"]')"));

await click('#facts [data-edit="when"]');
await submit("#whenForm", "#whenInput", "Thursdays after school");
check("desk: hours saved", (await text("#facts")).includes("Thursdays after school"));

await submit("#plantForm", "#plantInput", "fig");
await sleep(200);
check("desk: plant added with its months", (await js("document.querySelectorAll('#grow .plant').length")) === 1 && (await js("document.querySelectorAll('#grow .cal i.on').length")) === 2);
check("desk: ripe bar appears once plants exist", !(await js("document.querySelector('#ripeBar').hidden")));

await submit("#plantForm", "#plantInput", "goji");
await sleep(200);
check("desk: unknown plant asks for months", !(await js("document.querySelector('#ask').hidden")), await text("#askTitle"));
await click('#askMonths [data-m="7"]');
await click('#askMonths [data-m="8"]');
await click("#askSave");
check("desk: months stored once for that plant", (await js("JSON.stringify(store.species)")) === '{"Goji":[7,8]}');

await submit("#plantForm", "#plantInput", "FIG");
check("desk: duplicate plant ignored", (await js("plantsOf(byId('ella-community-library')).length")) === 2);

await click('#grow [data-ripe="Fig"]');
await sleep(200);
check("desk: ripe report", (await text('#grow [data-ripe="Fig"]')) === "Ripe · today");
check("desk: ripe dot on the pin", await js("!!document.querySelector('.leaflet-marker-icon .ripe-dot')"));

await js("document.querySelectorAll('#jobs [data-job]')[0].click()");
await submit("#helpForm", "#helpEmail", "nobody@example.com");
check("desk: help signup", (await text("#help")).includes("You're helping here: water."));
await shot("desk-panel.png");

await js("closeSite()");
await click('#months [data-m="9"]');
await sleep(200);
check("desk: September keeps only ripe sites bright", (await dimPins()) === N - 1, `${await dimPins()} dim`);
check("desk: month label", (await text("#ripeHead")) === "Ripe in September");
await shot("desk-month.png");
await click("#clearMonth");
check("desk: any month clears dimming", (await dimPins()) === 0);

await js("markers['hart-community-garden'].fire('click')");
await sleep(300);
check("desk: unconfirmed site asks", (await text("#stageBox")).includes("Is it still growing?"));
await click('#stageBox [data-stage="growing"]');
check("desk: confirmed growing", (await js("stageOf(byId('hart-community-garden'))")) === "growing");

await js("markers['ascension-lutheran-church'].fire('click')");
await sleep(300);
check("desk: fridge on site", (await text("#foodBox")).includes("right here"), (await text("#foodBox"))?.replace(/\n/g, " "));
await js("markers['civic-center-at-mountainside'].fire('click')");
await sleep(300);
check("desk: Seed Theatre fridge on site", (await text("#foodBox")).includes("Seed Theatre"));
await js("markers['f-i-denning-center-for-family-and-community-resources'].fire('click')");
await sleep(300);
check("desk: no free food line when none is near", (await js("document.querySelector('#foodBox').innerHTML.trim()")) === "");

await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
check("desk: Escape closes panel", await js("document.querySelector('#panel').hidden"));

check("desk: group cards", (await js("document.querySelectorAll('#groups .group').length")) > 5, await js("document.querySelectorAll('#groups .group').length"));
await click('#groups [data-partner="S.E.E.D. Chattanooga"]');
await sleep(800);
check("desk: group card filters the map", (await pins()) === 2, await pins());
await click('[data-filter^="partner:"]');
check("desk: partner chip clears", (await pins()) === N);

await click("#helpDoor");
await sleep(1500);
check("desk: lend a hand opens nearest garden at help", (await js("document.querySelector('#help').classList.contains('flash')")) && !!(await text("#panel h2")), await text("#panel h2"));
await js("closeSite()");

await click("[data-add]");
await js("document.querySelector('#aName').value = 'Test Garden'; document.querySelector('#aAddr').value = '1000 E 30th St, Chattanooga, TN'");
await click('#aKinds [data-kind="garden"]');
await js("document.querySelector('#addForm').requestSubmit()");
await sleep(5000);
check("desk: add a garden places a pin", (await js("SITES.length")) === N + 1 && (await text("#panel h2")) === "Test Garden", await text("#aErr"));

await go("", 7000);
check("desk: edits survive a reload", (await js("plantsOf(byId('ella-community-library')).join()")) === "Fig,Goji" && (await js("SITES.length")) === N + 1);

await go("?site=farm-park", 7000);
check("desk: ?site deep link", (await text("#panel h2")) === "Farm Park");

// ── phone ──────────────────────────────────────────────────────

await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await go("?reset", 8000);
check("phone: no sideways scroll", await js("document.documentElement.scrollWidth <= innerWidth + 1"), await js("document.documentElement.scrollWidth"));
await shot("phone-home.png");
await js("markers['st-elmo-united-methodist-church'].fire('click')");
await sleep(600);
check("phone: panel is a bottom sheet", await js("(() => { const r = document.querySelector('#panel').getBoundingClientRect(); return r.left === 0 && Math.abs(r.bottom - document.querySelector('.stage').getBoundingClientRect().bottom) < 2; })()"));
check("phone: pin shows between the top and the sheet", await js("(() => { const p = map.latLngToContainerPoint([byId('st-elmo-united-methodist-church').lat, byId('st-elmo-united-methodist-church').lng]); return p.y > 20 && p.y < document.querySelector('#panel').offsetTop - 10 && document.querySelector('#brand').hidden; })()"));
await shot("phone-panel.png");
await js("closeSite()");
check("phone: brand card returns on close", !(await js("document.querySelector('#brand').hidden")));
await click("#nearBtn");
await sleep(1500);
check("phone: find a garden centers the pin above the sheet", await js("(() => { const s = byId(activeId); const p = map.latLngToContainerPoint([s.lat, s.lng]); return p.y > 20 && p.y < document.querySelector('#panel').offsetTop - 10; })()"), await text("#panel h2"));
await shot("phone-near.png");

console.log(errors.length ? "JS errors:\n  " + errors.join("\n  ") : "no JS errors");
console.log(fails ? `${fails} FAILED` : "all passed");
chrome.kill();
process.exit(fails ? 1 : 0);
