// Only used after a publisher returned 404. Keep the published URL as the identity for
// signing, caches, removal and revocation. Never take a destination host from page markup.
import * as cheerio from "cheerio";
import { sql } from "../db.ts";
import { sha256 } from "../lib/ids.ts";

/** Publisher moves that preserve the complete asset key. */
function movedAsset(url: string): string | undefined {
  const cover = /^https:\/\/eugeneyan\.com\/assets\/og_image\/([\w-]+)\.(?:png|webp)$/.exec(url);
  if (cover) return "https://eugeneyan.com/assets/og_image/" + cover[1] + ".jpg";
  const legacy = /^https:\/\/www\.agibot\.com\.cn(\/(?:file\/ueditor\/php\/upload\/image|public\/uploads\/images|public\/static\/index\/images)\/(?:[\w-]+\/)*[\w-]+\.(?:png|jpe?g|gif|webp))$/i.exec(url);
  if (legacy) return "https://cms-tos.agibot.com/legacy/cn" + legacy[1];
  const medium = /^https:\/\/www\.llamaindex\.ai\/blog\/images\/((?:0\*[\w-]{16}|1\*[\w-]{22})(?:\.(?:png|jpe?g|gif|webp))?)$/.exec(url);
  if (medium) return "https://miro.medium.com/v2/" + medium[1];
  const research = /^https:\/\/research\.beingbeyond\.com(\/[\w-]+\/images\/[\w.-]+\.(?:png|jpe?g|webp|gif))$/.exec(url);
  if (research) return "https://beingbeyond.com/media/research" + research[1];
  const blog = /^https:\/\/openrouter\.ai\/blog\/images\/blog\/((?:battle-royale\/)?[\w.-]+\.(?:png|jpe?g|webp)|battle-royale\/dots\/[A-Z]\.svg)$/.exec(url);
  if (blog) return "https://openrouter.ai/blog/images/" + blog[1];
}

async function displayingPages(url: string): Promise<string[]> {
  const rows = await sql<{ url: string }[]>`
    SELECT DISTINCT a.url FROM media_displays d JOIN articles a ON a.id=d.article_id
    WHERE d.url_hash=${sha256(url)} AND d.url=${url} LIMIT 2`;
  return rows.map(r => r.url);
}

const POST = /^https:\/\/(?:lilianweng\.github\.io\/posts|rdi\.berkeley\.edu\/blog)\//;
function buildAsset(url: string) {
  const mistral = /^https:\/\/mistral\.ai\/_astro\/((?:[\w.@()-]|%20|%E2%80%94)+)_[a-zA-Z0-9]+\.webp(?:\?dpl=[\w-]+)?$/.exec(url);
  if (mistral) return { name: mistral[1], page: "https://mistral.ai/news/" };
  const goodfire = /^https:\/\/www\.goodfire\.com\/_astro\/([\w-]+)\.[\w-]{8}(?:_[a-zA-Z0-9]+)?\.(png|webp)$/.exec(url);
  if (goodfire) return { name: goodfire[1] + "." + goodfire[2], page: "https://www.goodfire.com/research/" };
}

/** Older imports used a slashless article URL to resolve relative src values. An address
 * shared by multiple posts is ambiguous, even when each post has a file with that name. */
export async function relocatedImage(
  url: string,
  readPage: (url: string) => Promise<string | undefined>,
  owners = displayingPages,
): Promise<string | undefined> {
  const moved = movedAsset(url);
  if (moved) return moved;
  const prefix = POST.exec(url)?.[0];
  const astro = buildAsset(url);
  if (!prefix && !astro) return;
  const pages = await owners(url);
  if (pages.length !== 1) return;
  const page = pages[0]!;
  if (prefix) {
    const relative = url.slice(prefix.length);
    if (!page.startsWith(prefix) || !/^[\w-]+\/?$/.test(page.slice(prefix.length))) return;
    if (!/^(?:(?:images|figures)\/)?[\w.-]+\.(?:png|jpe?g|webp|gif|svg)$/i.test(relative)) return;
    return page.replace(/\/$/, "") + "/" + relative;
  }
  // Astro changes the build suffix. Only use a unique matching file in this same article.
  if (!astro || !page.startsWith(astro.page) || !/^[\w-]+\/?$/.test(page.slice(astro.page.length))) return;
  const html = await readPage(page);
  if (!html) return;
  const $ = cheerio.load(html);
  const matches = new Set<string>();
  for (const el of $("img[src], video[poster]")) {
    const src = URL.parse($(el).attr(el.name === "video" ? "poster" : "src")!, page)?.href;
    if (!src) continue;
    const asset = buildAsset(src);
    if (asset && asset.page === astro.page && asset.name === astro.name) matches.add(src);
  }
  const [src] = matches;
  return matches.size === 1 && src !== url ? src : undefined;
}
