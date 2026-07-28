import { spawn } from "node:child_process";
import { mkdirSync, readlinkSync, rmSync } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { ChromeSetupError } from "./chromeResolver.js";
import { dataDir } from "./paths.js";

const CDP_HOST = "127.0.0.1";
const CDP_PORT = 9222;
const USER_DATA_DIR = process.env.CHROME_USER_DATA_DIR || join(dataDir(), "chrome-profile");

export const STEALTH_ENABLED = /^(1|true)$/i.test(process.env.ACTIVATE_STEALTH_PLUGIN || "");

// Le bac à sable de Chrome est une vraie protection : on ne le désactive que
// là où il ne peut pas fonctionner — sous root (Chrome refuse alors de démarrer
// tout court), ce qui est le cas dans le conteneur. Sur une machine normale,
// le binaire autonome tourne donc sandboxé. CHROME_NO_SANDBOX force la main.
const NO_SANDBOX = process.env.CHROME_NO_SANDBOX
  ? /^(1|true)$/i.test(process.env.CHROME_NO_SANDBOX)
  : process.getuid?.() === 0;

// --remote-allow-origins=* : sinon Chrome rejette toute connexion DevTools
// ("Rejected an incoming WebSocket connection..."). Voir le RFC dans le repo
// work (coderhammer/work, rfc/0001-remote-browser-control.md).
//
// Rendu logiciel : on garde UNIQUEMENT --enable-unsafe-swiftshader, PAS
// --use-gl=angle --use-angle=swiftshader (incident 2026-07-21 : gpu-process en
// busy-loop, 606% CPU sur le nœud, conteneur pourtant sans session active).
//
// Ce que faisaient les deux flags retirés : forcer TOUT le compositing (pas
// seulement le WebGL) sur le backend SwiftShader/Vulkan d'ANGLE — rendu 100%
// software y compris pour composer les frames du screencast. Coûteux et sans
// contrepartie : mesuré en conteneur, --use-angle=swiftshader ~double le CPU
// du gpu-process (warmup + coût par frame composée) sans rien rendre de plus.
//
// Ce que --enable-unsafe-swiftshader (conservé) apporte : il autorise le
// fallback SwiftShader d'ANGLE UNIQUEMENT là où il faut (contextes WebGL/3D,
// sinon "gris"/getContext('webgl') null sur les Chrome récents où le fallback
// auto est verrouillé), sans imposer SwiftShader au compositing 2D.
//
// Vérifié empiriquement (probe rouge vs bleu comparé par SHA-256, cf. PR) :
// avec ce seul flag, le DOM screencast (y compris de bout en bout via l'app)
// ET le WebGL rendent correctement. NB : le busy-loop permanent observé en
// prod n'a pas été reproduit tel quel dans le sandbox de dev (screencast
// headless throttlé sans vraie surface) — retirer le compositing software
// forcé est le remède documenté et ne peut, au pire, qu'être neutre côté CPU.
const CHROME_ARGS = [
  "--headless=new",
  ...(NO_SANDBOX ? ["--no-sandbox"] : []),
  `--remote-debugging-port=${CDP_PORT}`,
  `--remote-debugging-address=${CDP_HOST}`,
  "--remote-allow-origins=*",
  `--user-data-dir=${USER_DATA_DIR}`,
  "--enable-unsafe-swiftshader",
  "--window-size=1512,982",
  // puppeteer-extra-plugin-stealth pose ce flag lui-même via son hook
  // `beforeLaunch`, qui ne se déclenche jamais ici puisque Chrome est démarré
  // par `spawnChrome()` et non par puppeteer (on se contente de `.connect()`
  // dans cdpClient.js) — on le reproduit donc à la main.
  ...(STEALTH_ENABLED ? ["--disable-blink-features=AutomationControlled"] : []),
];

export const CDP_BASE_URL = `http://${CDP_HOST}:${CDP_PORT}`;

/**
 * Chromium pose un SingletonLock dans le profil : un symlink dont la cible est
 * `<hostname>-<pid>`. S'il survit à la mort du navigateur (kill, crash,
 * conteneur recréé), le Chromium suivant croit le profil « utilisé par un autre
 * ordinateur » et REFUSE de démarrer (exit 21). C'était traité dans
 * entrypoint.sh, qui purgeait sans condition — vrai en conteneur (rien d'autre
 * ne tourne), faux pour un binaire sur une machine où une autre instance peut
 * légitimement détenir le lock. On ne purge donc que si le lock est mort :
 * autre machine, ou processus disparu.
 */
function purgeStaleSingletonLock() {
  let target;
  try {
    target = readlinkSync(join(USER_DATA_DIR, "SingletonLock"));
  } catch {
    return; // pas de lock (ou pas un symlink : Windows) — rien à faire
  }

  const match = /^(.*)-(\d+)$/.exec(target);
  if (match) {
    const [, lockHost, lockPid] = match;
    if (lockHost === hostname()) {
      try {
        process.kill(Number(lockPid), 0); // signal 0 = test d'existence
        return; // le détenteur est bien vivant : on laisse Chrome se plaindre
      } catch {
        // ESRCH : plus personne derrière ce lock
      }
    }
  }

  console.log(`Removing a stale Chrome lock left by ${target}`);
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    rmSync(join(USER_DATA_DIR, name), { force: true });
  }
}

let shuttingDown = false;

export function spawnChrome(chromePath) {
  mkdirSync(USER_DATA_DIR, { recursive: true });
  purgeStaleSingletonLock();

  const proc = spawn(chromePath, CHROME_ARGS, { stdio: ["ignore", "pipe", "pipe"] });

  // Les dernières lignes de stderr, pour pouvoir expliquer une mort précoce
  // au lieu de se contenter d'un code de sortie (« exit 127 » n'aide personne).
  const stderrTail = [];
  proc.stdout.on("data", (d) => process.stdout.write(`[chrome] ${d}`));
  proc.stderr.on("data", (d) => {
    process.stderr.write(`[chrome] ${d}`);
    stderrTail.push(String(d));
    if (stderrTail.length > 20) stderrTail.shift();
  });

  proc.on("error", (err) => {
    if (shuttingDown) return;
    console.error(explainChromeFailure(chromePath, err.code === "ENOENT" ? 127 : null, [err.message]));
    process.exit(1);
  });

  proc.on("exit", (code) => {
    if (shuttingDown) return;
    console.error(explainChromeFailure(chromePath, code, stderrTail));
    process.exit(1);
  });

  // Sans ça, Ctrl+C sur le binaire laisse un Chrome orphelin (et son profil
  // verrouillé) : dans le conteneur, Docker faisait le ménage pour nous.
  const stop = (signal) => {
    shuttingDown = true;
    // On laisse Chrome mourir de sa belle mort : c'est comme ça qu'il retire
    // lui-même son SingletonLock. Au-delà de 3s, tant pis (le purge au
    // démarrage suivant rattrapera).
    proc.once("exit", () => process.exit(0));
    proc.kill(signal);
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("exit", () => {
    shuttingDown = true;
    proc.kill("SIGKILL");
  });

  return proc;
}

function explainChromeFailure(chromePath, code, stderrTail) {
  const details = stderrTail.join("").trim();
  const lines = [`Chrome exited unexpectedly (code ${code}).`, `  ${chromePath}`];

  const missingLib = /error while loading shared libraries: ([^:]+)/.exec(details);
  if (missingLib) {
    lines.push(
      `  Missing shared library: ${missingLib[1]}`,
      "  Install the package that provides it (on Debian/Ubuntu, `apt-file search` will name it).",
    );
  } else if (code === 21) {
    lines.push(
      `  The profile in ${USER_DATA_DIR} looks locked by another Chrome.`,
      "  Close it, or point CHROME_USER_DATA_DIR at another directory.",
    );
  } else if (platform() === "linux" && !NO_SANDBOX && /sandbox/i.test(details)) {
    lines.push(
      "  Chrome's sandbox refused to start (common in containers and on hardened kernels).",
      "  Retry with CHROME_NO_SANDBOX=1 if you trust the pages you are going to open.",
    );
  }

  if (details) lines.push("", "Chrome said:", details);
  return lines.join("\n");
}

export async function waitForChrome(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${CDP_BASE_URL}/json/version`);
      if (res.ok) return;
    } catch {
      // pas encore prêt
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new ChromeSetupError(
    `Chrome started but its DevTools endpoint never answered on ${CDP_BASE_URL} (waited ${timeoutMs}ms).`,
  );
}
