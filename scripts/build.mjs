#!/usr/bin/env node
// Compile browser-remote en un exécutable autonome (aucun Node, aucun Docker
// requis sur la machine cible — seul Chrome reste une dépendance externe, que
// le binaire trouve ou télécharge lui-même au premier lancement).
//
//   node scripts/build.mjs                  # pour la machine courante
//   node scripts/build.mjs --all            # les 5 plateformes publiées
//   node scripts/build.mjs --target=bun-darwin-arm64
//
// Nécessite `bun` (https://bun.sh) : c'est lui qui embarque son propre runtime
// dans le binaire. Bun ne sert QU'À ÇA — le serveur tourne sous Node partout
// ailleurs (dev, image Docker), et rien dans le code n'est spécifique à Bun.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const generated = join(root, "src", "generated");

const TARGETS = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-arm64",
  "bun-windows-x64",
];

const args = process.argv.slice(2);
const explicit = args.filter((a) => a.startsWith("--target=")).map((a) => a.slice("--target=".length));
const targets = args.includes("--all") ? TARGETS : explicit.length ? explicit : [null];

if (spawnSync("bun", ["--version"], { stdio: "ignore" }).status !== 0) {
  console.error("bun is required to build the standalone binary — see https://bun.sh");
  process.exit(1);
}

// L'UI, transformée en module pour que le bundler l'embarque (voir src/assets.js).
mkdirSync(generated, { recursive: true });
const html = readFileSync(join(root, "src", "public", "index.html"), "utf8");
writeFileSync(join(generated, "assets.js"), `export const INDEX_HTML = ${JSON.stringify(html)};\n`);

try {
  for (const target of targets) {
    const suffix = target ? `-${target.replace("bun-", "")}` : "";
    const outfile = join(root, "dist", `browser-remote${suffix}`) + (target?.includes("windows") ? ".exe" : "");
    const cmd = [
      "build",
      "--compile",
      "--minify",
      "--sourcemap",
      ...(target ? [`--target=${target}`] : []),
      "src/cli.js",
      "--outfile",
      outfile,
    ];
    console.log(`\n▸ ${target || "host"}`);
    const { status } = spawnSync("bun", cmd, { cwd: root, stdio: "inherit" });
    if (status !== 0) process.exit(status ?? 1);
  }
} finally {
  // Ne jamais laisser traîner le module généré : il masquerait `src/public/`
  // au prochain `npm start` et servirait une UI figée à la date du build.
  rmSync(generated, { recursive: true, force: true });
}
