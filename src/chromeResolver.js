import { accessSync, constants, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir, platform } from "node:os";
import {
  Browser,
  detectBrowserPlatform,
  getInstalledBrowsers,
  install,
  resolveBuildId,
} from "@puppeteer/browsers";
import { cacheDir } from "./paths.js";

// Trouver un Chrome utilisable, dans cet ordre :
//
//   1. CHROME_BIN, si posé — et on ÉCHOUE s'il est invalide, sans se rabattre
//      sur la suite : l'utilisateur a exprimé une intention explicite, télécharger
//      170 Mo en douce derrière son dos serait un mauvais service.
//   2. un Chrome/Chromium/Edge déjà installé sur la machine ;
//   3. un Chrome déjà téléchargé par nos soins lors d'un lancement précédent ;
//   4. téléchargement (désactivable par BROWSER_REMOTE_NO_DOWNLOAD=1).
//
// L'image Docker pose CHROME_BIN=/usr/bin/chromium : elle s'arrête donc à
// l'étape 1 et ne touche jamais au reste (comportement strictement inchangé).

const LINUX_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium-browser",
  "chromium",
  "microsoft-edge-stable",
  "microsoft-edge",
];

function systemCandidates() {
  const home = homedir();
  if (platform() === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (platform() === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    return roots.flatMap((root) => [
      join(root, "Google\\Chrome\\Application\\chrome.exe"),
      join(root, "Microsoft\\Edge\\Application\\msedge.exe"),
    ]);
  }
  return [
    ...LINUX_NAMES.map((name) => which(name)).filter(Boolean),
    "/opt/google/chrome/chrome",
    "/snap/bin/chromium",
  ];
}

/** Équivalent minimal de `which`, sans dépendre d'un shell. */
function which(name) {
  const exts = platform() === "win32" ? (process.env.PATHEXT || ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Une erreur qu'on présente telle quelle à l'utilisateur (message déjà rédigé
// pour être lu), par opposition à une stack trace de bug.
export class ChromeSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = "ChromeSetupError";
    this.userFacing = true;
  }
}

function resolveExplicit(value) {
  const path = isAbsolute(value) || value.includes("/") || value.includes("\\") ? value : which(value);
  if (path && isExecutable(path)) return path;
  throw new ChromeSetupError(
    `CHROME_BIN is set to "${value}" but no executable was found there.\n` +
      `  - if the path is wrong, fix it or unset CHROME_BIN to let browser-remote find a browser itself\n` +
      `  - if the file exists, check it is executable (chmod +x)`,
  );
}

async function findDownloaded() {
  const installed = await getInstalledBrowsers({ cacheDir: cacheDir() }).catch(() => []);
  // Le plus récent d'abord — on ne garde pas les anciens volontairement, mais
  // une mise à jour de Chrome laisse les deux versions dans le cache.
  const chromes = installed
    .filter((b) => b.browser === "chrome" && existsSync(b.executablePath))
    .sort((a, b) => b.buildId.localeCompare(a.buildId, undefined, { numeric: true }));
  return chromes[0]?.executablePath || null;
}

async function download() {
  if (/^(1|true)$/i.test(process.env.BROWSER_REMOTE_NO_DOWNLOAD || "")) {
    throw new ChromeSetupError(
      "No Chrome found on this machine, and downloading is disabled (BROWSER_REMOTE_NO_DOWNLOAD).\n" +
        "  - install Chrome or Chromium, or\n" +
        "  - point CHROME_BIN at an existing browser, or\n" +
        "  - unset BROWSER_REMOTE_NO_DOWNLOAD to let browser-remote fetch its own copy",
    );
  }

  const browserPlatform = detectBrowserPlatform();
  if (!browserPlatform) {
    throw new ChromeSetupError(
      `No Chrome found, and this platform (${platform()}/${process.arch}) has no Chrome build to download.\n` +
        "Install a browser yourself and point CHROME_BIN at it.",
    );
  }

  const tag = process.env.CHROME_VERSION || "stable";
  console.log(`No Chrome found on this machine — downloading one (${tag}, ~170 MB, once).`);

  let buildId;
  try {
    buildId = await resolveBuildId(Browser.CHROME, browserPlatform, tag);
  } catch (err) {
    throw new ChromeSetupError(
      `No Chrome found on this machine, and the download could not start: ${err.message}\n` +
        "  - check your network connection (or set CHROME_BIN to a local browser to work offline)",
    );
  }

  let lastPercent = -1;
  const installed = await install({
    browser: Browser.CHROME,
    buildId,
    cacheDir: cacheDir(),
    downloadProgressCallback: (downloaded, total) => {
      const percent = Math.floor((downloaded / total) * 100);
      // Une ligne tous les 10% : ces logs finissent souvent dans un fichier,
      // une barre de progression à 60 fps n'y a pas sa place.
      if (percent >= lastPercent + 10) {
        lastPercent = percent;
        console.log(`  downloading Chrome ${buildId}… ${percent}%`);
      }
    },
  });
  console.log(`Chrome ${buildId} installed in ${cacheDir()}`);
  return installed.executablePath;
}

// Paquets Debian/Ubuntu fournissant les bibliothèques dont Chrome a besoin.
// Un Chrome téléchargé est autonome côté binaire, mais PAS côté .so système :
// c'est la principale chose que l'image Docker apportait gratuitement (apt).
const LIB_PACKAGES = {
  "libnss3.so": "libnss3",
  "libnssutil3.so": "libnss3",
  "libsmime3.so": "libnss3",
  "libnspr4.so": "libnspr4",
  "libatk-1.0.so.0": "libatk1.0-0",
  "libatk-bridge-2.0.so.0": "libatk-bridge2.0-0",
  "libatspi.so.0": "libatspi2.0-0",
  "libcups.so.2": "libcups2",
  "libdbus-1.so.3": "libdbus-1-3",
  "libdrm.so.2": "libdrm2",
  "libexpat.so.1": "libexpat1",
  "libudev.so.1": "libudev1",
  "libgbm.so.1": "libgbm1",
  "libxkbcommon.so.0": "libxkbcommon0",
  "libXcomposite.so.1": "libxcomposite1",
  "libXdamage.so.1": "libxdamage1",
  "libXfixes.so.3": "libxfixes3",
  "libXrandr.so.2": "libxrandr2",
  "libasound.so.2": "libasound2",
  "libpango-1.0.so.0": "libpango-1.0-0",
  "libcairo.so.2": "libcairo2",
  "libgtk-3.so.0": "libgtk-3-0",
  "libglib-2.0.so.0": "libglib2.0-0",
};

/**
 * Sur Linux, un Chrome dont il manque une bibliothèque partagée meurt à la
 * seconde où on le spawn, avec un message noyé dans stderr — on préfère le
 * dire avant, en nommant les paquets à installer.
 */
export function checkSharedLibraries(chromePath) {
  if (platform() !== "linux") return;

  let ldd;
  try {
    ldd = execFileSync("ldd", [chromePath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    // Pas de ldd (Alpine, musl…), ou binaire non-ELF : on ne sait pas vérifier,
    // ce n'est pas une raison de refuser de démarrer.
    return;
  }

  const missing = [...ldd.matchAll(/^\s*(\S+)\s*=>\s*not found/gm)].map((m) => m[1]);
  if (missing.length === 0) return;

  const packages = [...new Set(missing.map((lib) => LIB_PACKAGES[lib]).filter(Boolean))];
  const hint = packages.length
    ? `\nOn Debian/Ubuntu:\n  sudo apt-get install -y ${packages.join(" ")}`
    : "\nInstall the packages providing these libraries with your distribution's package manager.";

  throw new ChromeSetupError(
    `Chrome cannot start: ${missing.length} shared librar${missing.length > 1 ? "ies are" : "y is"} missing.\n` +
      `  ${chromePath}\n` +
      missing.map((lib) => `  - ${lib}`).join("\n") +
      hint,
  );
}

/** Renvoie le chemin d'un Chrome exécutable, ou lève une ChromeSetupError explicite. */
export async function resolveChrome() {
  if (process.env.CHROME_BIN) {
    const path = resolveExplicit(process.env.CHROME_BIN);
    checkSharedLibraries(path);
    return path;
  }

  for (const candidate of systemCandidates()) {
    if (isExecutable(candidate)) {
      console.log(`Using the browser already installed: ${candidate}`);
      checkSharedLibraries(candidate);
      return candidate;
    }
  }

  const cached = await findDownloaded();
  if (cached) {
    console.log(`Using the Chrome downloaded previously: ${cached}`);
    checkSharedLibraries(cached);
    return cached;
  }

  const downloaded = await download();
  checkSharedLibraries(downloaded);
  return downloaded;
}
