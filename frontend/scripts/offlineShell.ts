import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

const WORKER = "sw.js";
/** The line in public/sw.js this replaces; there it lists nothing, so the dev server's worker stays out of the way. */
const PLACEHOLDER = 'const SHELL = { version: "dev", files: [] };';

/** The pages kept, under the URLs they are opened by. */
const PAGES: Record<string, string> = { "index.html": "/", "privacy.html": "/privacy" };

/** The legacy .woff copies are only for browsers too old for this worker; a page about signing in is no use offline. */
function belongsInShell(file: string): boolean {
  return file !== WORKER && file !== "sign-in-elsewhere.html" && !file.endsWith(".woff") && !file.endsWith(".map");
}

/**
 * Writes the list of built files into the service worker in `dir`, with a
 * version hashed from their content and the worker's own. Any change to the
 * app therefore changes sw.js, which is what makes a browser install the new
 * shell; and a change to the worker alone still gets a cache of its own, so
 * installing it never touches the one in use.
 */
export function writeShell(dir: string): void {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1).replaceAll("\\", "/"))
    .filter(belongsInShell)
    .sort();

  const worker = join(dir, WORKER);
  const source = readFileSync(worker, "utf8");
  if (!source.includes(PLACEHOLDER)) throw new Error(`offline-shell: ${WORKER} has no "${PLACEHOLDER}" line`);

  const hash = createHash("sha256").update(source);
  for (const file of files) hash.update("\0").update(file).update("\0").update(readFileSync(join(dir, file)));
  const shell = { version: hash.digest("hex").slice(0, 16), files: files.map((file) => PAGES[file] ?? `/${file}`) };
  writeFileSync(worker, source.replace(PLACEHOLDER, `const SHELL = ${JSON.stringify(shell)};`));
}

/** Runs writeShell at the end of every build. */
export function offlineShell(): Plugin {
  return {
    name: "offline-shell",
    apply: "build",
    writeBundle: {
      sequential: true,
      order: "post",
      handler({ dir }) {
        if (!dir) throw new Error("offline-shell: no output directory");
        writeShell(dir);
      },
    },
  };
}
