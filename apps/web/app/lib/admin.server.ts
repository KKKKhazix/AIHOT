// Private page loaders (gray /preview/* and ModulePage.admin /admin/*) read the API with the
// visitor's own cookie; the web process holds no session. Unauthorized requests fail closed to 404
// so private routes never advertise themselves or redirect to a retired password login.
import { data } from "react-router";
import { fetchApi } from "./api.server.ts";

function privateHeaders(request: Request) {
  return { accept: "application/json", cookie: request.headers.get("cookie") ?? "", "user-agent": request.headers.get("user-agent") ?? "" };
}

async function getPrivate<T>(request: Request, path: string): Promise<T> {
  const res = await fetchApi(path, {
    headers: privateHeaders(request),
    signal: request.signal, timeoutMs: 30_000,
  });
  if (res.status === 401 || res.status === 404) throw data({ message: "not_found" }, { status: 404 });
  if (!res.ok) {
    let detail = `api ${res.status}`;
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? detail;
    } catch {
      // not JSON
    }
    throw data({ message: detail }, { status: res.status >= 500 ? 503 : res.status });
  }
  return (await res.json()) as T;
}

/** No cache keeps a gray or module-admin page: loaders using grayGet / adminPageGet answer with these headers. */
export const GRAY_HEADERS = { "Cache-Control": "private, no-store" };

/** Gray data (ModulePage.gray): only module-approved previewers (or dev stand-in); everyone else gets the site's 404. */
export async function grayGet<T>(request: Request, path: string): Promise<T> {
  await getPrivate(request, "/api/admin/preview");
  return getPrivate<T>(request, path);
}

/** The signed-in module admin reader; everyone else gets the site's 404. */
export function adminPageAccess(request: Request): Promise<{ name: string }> {
  return getPrivate(request, "/api/admin/page-access");
}

/** Read-only module admin page data, hidden from everyone else. */
export async function adminPageGet<T>(request: Request, path: string): Promise<T> {
  await adminPageAccess(request);
  return getPrivate<T>(request, path);
}
