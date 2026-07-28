import http from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { CDP_BASE_URL } from "./chrome.js";

// Reverse-proxy vers le CDP de Chrome (`/json/*` et `/devtools/*`), en local et
// sans TLS. C'était `http-proxy` — remplacé par ces quelques lignes parce que sa
// poignée de main WebSocket ne survit pas au binaire compilé. La vraie cause est
// en amont d'elle, dans le runtime : sous Bun, la socket brute donnée par
// `server.on("upgrade")` se lit mais ne s'écrit pas (on reçoit bien le 101 de
// Chrome, le client ne le voit jamais). Rien à corriger côté http-proxy, donc —
// le byte-à-byte est un cul-de-sac ici, quelle que soit la bibliothèque.
//
// D'où ce pont au niveau du PROTOCOLE plutôt que des octets : on termine le
// WebSocket du client avec `ws` (le seul chemin d'upgrade qui marche sur les
// deux runtimes — c'est déjà celui du screencast), on ouvre notre propre
// connexion vers Chrome, et on recopie les messages. Bonus : puisqu'on forge
// nous-mêmes la requête vers Chrome, plus besoin de réécrire quoi que ce soit
// pour contourner sa protection anti-DNS-rebinding (voir plus bas) — elle ne
// concerne plus que le chemin HTTP.
const { hostname: CDP_HOSTNAME, port: CDP_PORT } = new URL(CDP_BASE_URL);
const CDP_HOST_HEADER = `${CDP_HOSTNAME}:${CDP_PORT}`;

export function isProxiedPath(pathname) {
  return pathname.startsWith("/devtools/") || pathname.startsWith("/json/");
}

// Chrome refuse (500 "Host header is specified and is not an IP address or
// localhost") toute requête dont le header Host n'est pas localhost/une IP
// littérale — protection anti-DNS-rebinding, aucun flag pour la désactiver.
// On réécrit donc le Host avant de forwarder. Voir le RFC dans le repo work
// (coderhammer/work, rfc/0001-remote-browser-control.md).
export function proxyHttp(req, res) {
  const upstream = http.request(
    {
      host: CDP_HOSTNAME,
      port: CDP_PORT,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: CDP_HOST_HEADER },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    },
  );

  upstream.on("error", (err) => {
    console.error("cdp proxy error:", err.message);
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
    res.end(`cdp proxy error: ${err.message}`);
  });

  req.pipe(upstream);
}

const wss = new WebSocketServer({ noServer: true });

export function proxyWs(req, socket, head) {
  wss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(`ws://${CDP_HOST_HEADER}${req.url}`);

    // Un client qui parle dès l'ouverture (puppeteer envoie sa première commande
    // immédiatement) ne doit pas perdre ses messages le temps qu'on établisse
    // la connexion vers Chrome.
    const pending = [];
    upstream.on("open", () => {
      for (const [data, binary] of pending) upstream.send(data, { binary });
      pending.length = 0;
    });

    client.on("message", (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else if (upstream.readyState === WebSocket.CONNECTING) pending.push([data, isBinary]);
    });
    upstream.on("message", (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });

    // Les codes < 1000 ou de la plage réservée ne peuvent pas être renvoyés tels
    // quels (`ws` lèverait) — 1011 « internal error » fait office de repli.
    const closeBoth = (code, reason) => {
      const safe = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1011;
      for (const ws of [client, upstream]) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(safe, reason);
      }
    };
    client.on("close", (code, reason) => closeBoth(code, reason));
    upstream.on("close", (code, reason) => closeBoth(code, reason));
    client.on("error", (err) => closeBoth(1011, err.message));
    upstream.on("error", (err) => {
      console.error("cdp proxy ws error:", err.message);
      closeBoth(1011, err.message);
    });
  });
}
