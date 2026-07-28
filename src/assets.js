import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Un binaire compilé n'a pas de `src/public/` à côté de lui : l'UI doit voyager
// DANS l'exécutable. `scripts/build.mjs` écrit donc `src/generated/assets.js`
// (l'index.html transformé en module) juste avant le build, et le supprime
// juste après — il n'existe que le temps que le bundler l'avale.
//
// Conséquence : en dev et dans l'image Docker (où `src/public/` est bien là),
// ce module est absent, on retombe sur la lecture du fichier — donc éditer
// l'HTML reste immédiat, sans étape de génération. Et comme le fichier généré
// ne survit pas au build, il ne peut pas non plus servir une UI périmée.
let html;
try {
  ({ INDEX_HTML: html } = await import("./generated/assets.js"));
} catch {
  const dir = dirname(fileURLToPath(import.meta.url));
  html = await readFile(join(dir, "public", "index.html"), "utf8");
}

export const INDEX_HTML = html;
