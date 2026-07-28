#!/usr/bin/env node
// Vérification de bout en bout d'un browser-remote qui tourne déjà.
//
//   node scripts/smoke.mjs [http://127.0.0.1:3000]
//
// Le but est de couvrir ce qu'un simple `curl /` ne couvre pas : le proxy CDP
// (HTTP *et* WebSocket), le screencast, et la couche agent (puppeteer). C'est
// exactement le périmètre qui pourrait se comporter différemment selon le
// runtime — d'où son intérêt pour valider le binaire compilé face au Node de
// l'image Docker.
import http from "node:http";
import { WebSocket } from "ws";

const base = (process.argv[2] || "http://127.0.0.1:3000").replace(/\/$/, "");
const wsBase = base.replace(/^http/, "ws");

// Une vraie page servie en local : ni réseau, ni URL `data:` (que Chrome ne
// compose pas en headless — le screencast reste alors muet).
const PAGE = "<!doctype html><title>smoke</title><h1>hello</h1><button>go</button>";
const pageServer = http.createServer((_, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(PAGE);
});
await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;

let failed = 0;
async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL ${name} — ${err.message}`);
  }
}

const json = async (path, init) => {
  const res = await fetch(base + path, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}`);
  return res.json();
};

const post = (path, body) =>
  json(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });

/** Ouvre un WS, renvoie le premier message reçu (ou lève au bout de `timeoutMs`). */
function firstMessage(url, { timeoutMs = 15000, onOpen } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`no message within ${timeoutMs}ms`));
    }, timeoutMs);
    const done = (fn, arg) => {
      clearTimeout(timer);
      ws.close();
      fn(arg);
    };
    ws.on("open", () => onOpen?.(ws));
    ws.on("message", (data) => done(resolve, data));
    ws.on("error", (err) => done(reject, err));
  });
}

console.log(`browser-remote smoke test → ${base}\n`);

await check("UI served on /", async () => {
  const res = await fetch(base + "/");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  if (!html.includes("<title>")) throw new Error("response is not the UI");
  return `${html.length} bytes`;
});

await check("GET /api/tabs", async () => `${(await json("/api/tabs")).tabs.length} tab(s)`);

// Le proxy CDP en HTTP : c'est http-proxy qui répond, pas nous.
await check("CDP proxy (HTTP)", async () => (await json("/json/version"))["User-Agent"].split(" ").pop());

// …et en WebSocket (upgrade + réécriture du header Host). Le chemin le plus
// fragile de l'app, et le seul à dépendre des internes de node:http.
await check("CDP proxy (WebSocket)", async () => {
  const { webSocketDebuggerUrl } = await json("/json/version");
  const path = new URL(webSocketDebuggerUrl).pathname;
  const msg = await firstMessage(wsBase + path, {
    onOpen: (ws) => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" })),
  });
  const { result } = JSON.parse(msg);
  if (!result?.product) throw new Error(`unexpected reply: ${msg}`);
  return result.product;
});

// Le scénario documenté dans le README : un puppeteer EXTERNE qui pilote ce
// Chrome à travers le proxy. C'est l'usage le plus exigeant du pont WebSocket
// (sessions CDP multiples, attachement de cibles) — et celui qui a démasqué la
// différence de comportement entre Node et le binaire compilé.
await check("external puppeteer through the proxy", async () => {
  const { connect } = await import("puppeteer-core");
  const { webSocketDebuggerUrl } = await json("/json/version");
  const browser = await connect({ browserWSEndpoint: wsBase + new URL(webSocketDebuggerUrl).pathname });
  try {
    const page = await browser.newPage();
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
    const heading = await page.$eval("h1", (el) => el.textContent);
    if (heading !== "hello") throw new Error(`unexpected heading: ${heading}`);
    await page.close();
    return `page title "${await page.title().catch(() => "")}", h1 "${heading}"`;
  } finally {
    await browser.disconnect(); // surtout pas close() : ça tuerait le Chrome partagé
  }
});

const { id: tabId } = await post("/api/tabs", { url: pageUrl });

await check("screencast (WebSocket)", async () => {
  // Chrome ne compose que l'onglet actif : sans activation préalable, le
  // screencast s'ouvre mais ne pousse jamais la moindre frame (cf screencast.js).
  await post(`/api/tabs/${tabId}/activate`);
  const msg = await firstMessage(`${wsBase}/api/tabs/${tabId}/screencast`);
  const frame = JSON.parse(msg);
  if (!frame.data) throw new Error("frame without image data");
  return `first frame, ${frame.data.length} b64 chars`;
});

// La couche agent : puppeteer-core se connecte au même Chrome par CDP.
await check("agent: navigate + snapshot", async () => {
  const { tab: agentTab } = await post("/api/agent/tabs", { url: "about:blank" });
  await post("/api/agent/navigate", { tab: agentTab, url: pageUrl });
  const snap = await post("/api/agent/snapshot", { tab: agentTab });
  await fetch(`${base}/api/agent/tabs/${encodeURIComponent(agentTab)}`, { method: "DELETE" });
  // On veut la preuve que la page a VRAIMENT été rendue et parcourue : du texte
  // extrait du DOM, et le bouton repéré avec sa ref cliquable et ses coordonnées
  // (l'URL, elle, serait renvoyée même sans rendu).
  if (!snap.text?.includes("hello")) throw new Error(`no page text in snapshot: ${JSON.stringify(snap)}`);
  const button = snap.elements?.find((e) => e.tag === "button");
  if (!button?.ref) throw new Error(`button not found in snapshot: ${JSON.stringify(snap.elements)}`);
  return `text "${snap.text.replace(/\n/g, " ")}", button ref ${button.ref}`;
});

await fetch(`${base}/api/tabs/${tabId}`, { method: "DELETE" });

pageServer.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
