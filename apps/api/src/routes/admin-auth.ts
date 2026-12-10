// Read-only access guards and identity checks for gray preview pages (/preview/*) and module
// admin pages (ModulePage.admin). Engine web admin routes (/api/admin/* writes, /api/auth/*)
// are retired; every guard here permits GET/HEAD only, enforces private/no-store caching, and
// delegates identity exclusively to previewPrincipal / adminPagePrincipal.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { adminPagePrincipal, previewPrincipal } from "@aihot/backend/admin/preview";
import type { Previewer } from "@aihot/backend/modules";
import { sendProblem } from "../http/respond.ts";

function handlerError(req: FastifyRequest, reply: FastifyReply, error: unknown) {
  if (error instanceof ZodError) {
    return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: error.issues.map((issue) => `${issue.path.join(".") || "请求"}: ${issue.message}`).join("; ").slice(0, 300) });
  }
  if ((error as { statusCode?: number }).statusCode === 400 || error instanceof SyntaxError) {
    return sendProblem(req, reply, { status: 400, code: "invalid_request", detail: String((error as Error).message).slice(0, 300) });
  }
  if ((error as { code?: string }).code === "conflict") return sendProblem(req, reply, { status: 409, code: "conflict", detail: (error as Error).message });
  req.log.error({ err: error, path: req.url.split("?")[0] }, "admin api error");
  return sendProblem(req, reply, { status: 500, code: "internal_error", detail: String((error as Error).message).slice(0, 300) });
}

function readOnlyAccessHandler(
  load: (cookieHeader: string | undefined) => Promise<Previewer | null>,
  label: string,
  fn: (req: FastifyRequest, reply: FastifyReply, previewer: Previewer) => Promise<unknown>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "HEAD") {
      reply.header("Allow", "GET, HEAD");
      return sendProblem(req, reply, { status: 405, code: "method_not_allowed", detail: `${label} data is read-only.` });
    }
    const previewer = await load(req.headers.cookie);
    if (!previewer) return sendProblem(req, reply, { status: 401, code: "unauthorized", detail: `${label} access required.` });
    try {
      return await fn(req, reply, previewer);
    } catch (error) {
      return handlerError(req, reply, error);
    }
  };
}

/** Gray data is read-only, for development stand-in or module-approved previewers. */
export function previewHandler(fn: (req: FastifyRequest, reply: FastifyReply, previewer: Previewer) => Promise<unknown>) {
  return readOnlyAccessHandler(previewPrincipal, "Preview", fn);
}

/** Module admin page data is read-only, for development stand-in or module-approved admins. */
export function adminPageHandler(fn: (req: FastifyRequest, reply: FastifyReply, previewer: Previewer) => Promise<unknown>) {
  return readOnlyAccessHandler(adminPagePrincipal, "Admin page", fn);
}

export function registerAdminAuth(app: FastifyInstance) {
  for (const [path, load, label] of [
    ["/api/admin/preview", previewPrincipal, "Preview"],
    ["/api/admin/page-access", adminPagePrincipal, "Admin page"],
  ] as const) {
    app.get(path, async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const principal = await load(req.headers.cookie);
      if (!principal) return sendProblem(req, reply, { status: 401, code: "unauthorized", detail: `${label} access required.`, cacheControl: "private, no-store" });
      return { name: principal.name };
    });
  }
}
