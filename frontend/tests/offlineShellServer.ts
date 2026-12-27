import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html;charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/**
 * Builds the real app into `outDir`. `env` makes one release differ from
 * another. Each test worker builds into its own directory, so Vite's check for
 * a second build of the same project doesn't apply (--bypass-lock).
 */
export function buildRelease(outDir: string, env: Record<string, string> = {}): string {
  execFileSync("npx", ["vite", "build", "--outDir", outDir, "--emptyOutDir", "--bypass-lock"], { env: { ...process.env, ...env }, stdio: "pipe" });
  return outDir;
}

/** The hashed script a release's index.html starts. */
export function entryScript(dir: string): string {
  const src = /<script[^>]+src="(\/assets\/[^"]+)"/.exec(readFileSync(join(dir, "index.html"), "utf8"))?.[1];
  if (!src) throw new Error(`${dir}/index.html starts no script`);
  return src;
}

/**
 * Serves a build the way the backend does (SpaWebConfig): hashed files for a
 * year and a 404 when gone, everything else revalidated and falling back to
 * index.html. `serve` deploys another build, `down` drops every connection.
 */
export class ReleaseServer {
  down = false;
  /** Answers with this status instead, as a proxy does while the app restarts. */
  gatewayStatus: number | null = null;
  /** Paths answered 404 though the build has them. */
  readonly missing = new Set<string>();
  /** Files served in place of the build's, by path. */
  readonly replaced = new Map<string, string>();
  private readonly server: Server;

  constructor(private dir: string) {
    this.server = createServer((req, res) => {
      if (this.down) return void req.socket.destroy();
      if (this.gatewayStatus !== null) return void res.writeHead(this.gatewayStatus, { "Content-Type": "text/html" }).end("Bad gateway");
      this.answer(new URL(req.url ?? "/", "http://localhost").pathname, res);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    // localhost is a secure context, which a service worker needs.
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  serve(dir: string): void {
    this.dir = dir;
  }

  private answer(path: string, res: ServerResponse): void {
    if (path.startsWith("/api/")) return this.answerApi(path, res);
    const asset = path.startsWith("/assets/");
    const cache = asset ? "public, max-age=31536000, immutable" : "no-cache";
    const file = path === "/" ? "/index.html" : path === "/privacy" ? "/privacy.html" : path;
    const found = !this.missing.has(path) && existsSync(join(this.dir, file));
    if (!found && asset) return void res.writeHead(404).end();
    const name = found ? file : "/index.html";
    res.writeHead(200, { "Content-Type": TYPES[extname(name)] ?? "application/octet-stream", "Cache-Control": cache });
    res.end(this.replaced.get(path) ?? readFileSync(join(this.dir, name)));
  }

  private answerApi(path: string, res: ServerResponse): void {
    const json = (body: unknown): void => void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (path === "/api/geo") return void res.writeHead(204).end();
    if (path === "/api/auth/providers") return json({ enabled: false });
    if (path.startsWith("/api/agents/")) return json({ active: true, secondsRemaining: 300 });
    if (path.endsWith("/count")) return json(0);
    if (path.endsWith("/overview")) return json({ planes: [], clusters: [] });
    if (path === "/api/health") return json({ status: "UP" });
    json([]);
  }
}

/** A copy of a release's worker with one line changed. */
export function patchedWorker(dir: string, from: string, to: string): string {
  const source = readFileSync(join(dir, "sw.js"), "utf8");
  if (!source.includes(from)) throw new Error(`sw.js has no "${from}"`);
  return source.replace(from, to);
}

