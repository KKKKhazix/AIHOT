// Cookie helpers and development stand-in identity for preview and module admin pages.
// Engine password sign-in and /admin/* web sessions are retired: production admits only
// module-provided identities (such as the reader preview/admin list) and refuses DEV_AUTH_*.
import { config } from "../config.ts";

export interface DevPrincipal {
  name: string;
  dev: true;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // Other cookies need not be URI-encoded. A malformed value must not break cookie parsing.
    }
  }
  return out;
}

export function cookie(name: string, value: string, maxAgeSeconds: number, secure: boolean, path = "/"): string {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

/** Development's stand-in identity (DEV_AUTH_ROLE=admin); never in production. */
export function devPrincipal(): DevPrincipal | null {
  if (config.devAdmin && config.environmentName !== "production") return { name: config.devAdmin.displayName, dev: true };
  return null;
}

export function actorOf(p: DevPrincipal): string {
  return `dev:${p.name}`;
}
