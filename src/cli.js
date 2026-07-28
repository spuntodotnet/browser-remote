// Point d'entrée du binaire compilé. Deux modes, parce que le repo a deux
// exécutables (`npm start` et `npm run mcp`) et qu'un binaire autonome dont le
// serveur MCP réclamerait quand même Node d'installé raterait un peu sa cible.
//
//   browser-remote          le serveur (UI + API + CDP)
//   browser-remote --mcp    le serveur MCP sur stdio, à brancher dans un agent
//
// `node src/server.js` et `node mcp/server.js` restent les chemins de dev et
// celui de l'image Docker : ce fichier ne sert qu'au binaire.
if (process.argv.includes("--mcp")) {
  await import("../mcp/server.js");
} else {
  await import("./server.js");
}
