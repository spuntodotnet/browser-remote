import { homedir, platform } from "node:os";
import { join } from "node:path";

// En conteneur, tous ces chemins sont court-circuités par les variables d'env
// posées dans le Dockerfile (`CHROME_USER_DATA_DIR`) — ils ne servent qu'au
// binaire autonome, lancé sur une vraie machine où écrire dans /tmp ferait
// perdre le profil (donc les sessions connectées) à chaque redémarrage.

/** Données persistantes : profil Chrome (cookies, sessions). */
export function dataDir() {
  const home = homedir();
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "browser-remote");
  }
  if (platform() === "darwin") {
    return join(home, "Library", "Application Support", "browser-remote");
  }
  return join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "browser-remote");
}

/** Données re-téléchargeables : Chrome installé par nos soins. */
export function cacheDir() {
  if (process.env.BROWSER_REMOTE_CACHE_DIR) return process.env.BROWSER_REMOTE_CACHE_DIR;
  const home = homedir();
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "browser-remote", "cache");
  }
  if (platform() === "darwin") {
    return join(home, "Library", "Caches", "browser-remote");
  }
  return join(process.env.XDG_CACHE_HOME || join(home, ".cache"), "browser-remote");
}
