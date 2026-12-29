import { mkdir, readdir, rename } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import { isApiOwned, resolveRedirect } from "@aihot/contracts/http-policy";
import { DEPLOYMENT } from "@aihot/site";

const DEV_API_BASE = new URL(process.env.API_BASE_URL || "http://127.0.0.1:3001");

/** Development stand-in for the merged server: shared redirects and api-owned path forwarding. */
function devEdge(): Plugin {
  return {
    name: "aihot-dev-edge",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url ?? "/";
        const qi = raw.indexOf("?");
        const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
        const search = qi >= 0 ? raw.slice(qi) : "";
        if (pathname.startsWith("/@") || pathname.startsWith("/node_modules/") || pathname.startsWith("/app/") || pathname.startsWith("/__")) return next();
        const decision = resolveRedirect(pathname, search);
        if (decision) {
          for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
          if (decision.location) res.setHeader("Location", decision.location);
          res.statusCode = decision.status;
          return res.end();
        }
        if (!isApiOwned(pathname)) return next();
        const headers = { ...req.headers };
        // The api sees the Host it gets in production.
        if (DEPLOYMENT.originHost) headers.host = DEPLOYMENT.originHost;
        const upstream = httpRequest(
          { hostname: DEV_API_BASE.hostname, port: DEV_API_BASE.port, path: req.url, method: req.method, headers, timeout: 60_000 },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.on("error", () => res.destroy());
            up.pipe(res);
          },
        );
        upstream.on("timeout", () => upstream.destroy(new Error("api proxy timeout")));
        upstream.on("error", () => {
          if (res.headersSent) res.destroy();
          else { res.statusCode = 502; res.end("api unavailable"); }
        });
        res.once("close", () => { if (!res.writableEnded) upstream.destroy(); });
        req.once("aborted", () => upstream.destroy());
        req.pipe(upstream);
      });
    },
  };
}

/** Generate hidden client SourceMaps and move them out of `client/assets` into private `build/maps`. */
function privateClientSourcemaps(): Plugin {
  return {
    name: "aihot-private-sourcemaps",
    apply: "build",
    configEnvironment(name, config) {
      // Keep logical assignment and optional chaining out of the shared chunk on older Blink shells.
      if (name === "client") return { build: { ...config.build, target: ["chrome79", "safari16", "firefox104"], sourcemap: "hidden" } };
      return undefined;
    },
    async closeBundle() {
      const env = (this as { environment?: { name?: string; config?: { build?: { outDir?: string; ssr?: unknown } } } }).environment;
      const outDir = env ? (env.name === "client" ? env.config?.build?.outDir : undefined) : undefined;
      if (!outDir) return;
      const assetsDir = path.join(outDir, "assets");
      const mapsDir = path.resolve(outDir, "../maps");
      const entries = await readdir(assetsDir, { recursive: true, withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".js.map")) continue;
        const from = path.join(entry.parentPath, entry.name);
        const rel = path.relative(assetsDir, from);
        const to = path.join(mapsDir, rel);
        await mkdir(path.dirname(to), { recursive: true });
        await rename(from, to);
      }
    },
  };
}

export default defineConfig({
  plugins: [devEdge(), tailwindcss(), reactRouter(), privateClientSourcemaps()],
  // The modules' pages import the engine's web code by this name (tsconfig.json paths).
  resolve: { alias: { "@aihot/web/": `${path.resolve(import.meta.dirname, "app")}/` } },
  server: { port: 3000, strictPort: true },
  build: {
    rolldownOptions: {
      output: {
        // Keep the framework stable across releases and reused shell code in one browser cache
        // entry, including the site and industry packages and the search every page mounts. Feature
        // code shares only with its users: admin pages do not need to download the public feed and
        // article readers. Every file is one more request a new reader makes, so the feed pages'
        // components travel together instead of one file each.
        codeSplitting: {
          groups: [
            // Neither the canvas renderer nor the QR encoder belongs on the initial reading path.
            { name: "poster-canvas", test: /[\\/]lib[\\/]poster\.ts$|node_modules[\\/]uqr[\\/]/, priority: 5 },
            { name: "framework", test: /node_modules[\\/](?:react|react-dom|scheduler|react-router|@react-router|cookie|set-cookie-parser|turbo-stream)[\\/]/, priority: 30 },
            { name: "shared", test: /apps[\\/]web[\\/]app[\\/](?:(?!features[\\/]|routes[\\/]|lib[\\/]poster\.ts)|features[\\/]search[\\/])|[\\/](?:industry|site)[\\/]/, minShareCount: 2, priority: 10 },
            { name: "feed", test: /apps[\\/]web[\\/]app[\\/]features[\\/](?:feed[\\/]|hot[\\/]|item[\\/]preview\.)|packages[\\/]contracts[\\/]src[\\/]mentions\.ts$/, minShareCount: 2, priority: 10 },
          ],
        },
      },
    },
  },
});
