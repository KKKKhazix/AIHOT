import { actorOf, devPrincipal } from "./auth.ts";
import { serverModules, type Previewer } from "../modules.ts";

/** Gray pages admit the development stand-in (outside production) and module-provided previewers. */
export async function previewPrincipal(cookieHeader: string | undefined): Promise<Previewer | null> {
  const dev = devPrincipal();
  if (dev) return { name: dev.name, actor: actorOf(dev) };
  const preview = serverModules().find((module) => module.preview)?.preview;
  return preview ? preview(cookieHeader) : null;
}

/** Module admin pages (ModulePage.admin) admit the development stand-in (outside production) and module-provided admins. */
export async function adminPagePrincipal(cookieHeader: string | undefined): Promise<Previewer | null> {
  const dev = devPrincipal();
  if (dev) return { name: dev.name, actor: actorOf(dev) };
  const identify = serverModules().find((module) => module.admin)?.admin;
  return identify ? identify(cookieHeader) : null;
}
