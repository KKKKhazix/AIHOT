// Industry-agnostic canonical event signature, symmetric hard-conflict guard, and three-channel
// bilingual sparse similarity. Domain vocabularies are injected via IndustryGroupingPack
// (defaulting to industry/taxonomy.ts GROUPING_PACK). Pure module: zero DB, zero network/providers.
import type { ActionClass, ConflictLevel, IndustryGroupingPack } from "@aihot/contracts/grouping";
import { GROUPING_PACK } from "@aihot/industry/taxonomy";

export interface SignatureInput {
  id: string;
  title: string;
  titleZh?: string | null;
  summaryZh?: string | null;
  bodyHead?: string | null;
  url?: string | null;
  sourceId?: string | null;
  firstParty?: boolean;
  scope?: string | null;
  subjects?: readonly string[] | null;
  factFrame?: { subject?: string | null; action?: string | null; object?: string | null; occurredAt?: string | null } | null;
  publishedAt?: Date | string | null;
  discoveredAt?: Date | string | null;
  publicationTime?: string | null;
  xPost?: { tweetId?: string | null; replyTo?: string | null; quotedTweetId?: string | null } | null;
}

export interface CanonicalSignature {
  readonly id: string;
  readonly entities: ReadonlySet<string>;
  readonly primarySubjects: ReadonlySet<string>;
  readonly surfaces: ReadonlySet<string>;
  readonly hardwareSkus: ReadonlySet<string>;
  readonly factObjTokens: ReadonlySet<string>;
  readonly rawProper: ReadonlySet<string>;
  readonly titlePvs: ReadonlyMap<string, ReadonlySet<string>>;
  readonly objPvs: ReadonlyMap<string, ReadonlySet<string>>;
  readonly bareProductVers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly standaloneVers: ReadonlySet<string>;
  readonly namedModels: ReadonlySet<string>;
  readonly adapterSeries: ReadonlySet<string>;
  readonly titleBenchmarks: ReadonlySet<string>;
  readonly researchOrgs: ReadonlySet<string>;
  readonly isRoundup: boolean;
  readonly action: ActionClass;
  readonly artifacts: ReadonlySet<string>;
  readonly tweetRefs: ReadonlySet<string>;
  readonly slotTokens: ReadonlySet<string>;
  readonly titleEn: ReadonlySet<string>;
  readonly titleZh: ReadonlySet<string>;
  readonly enTokens: ReadonlySet<string>;
  readonly zhTokens: ReadonlySet<string>;
  readonly coreTokens: ReadonlySet<string>;
  readonly effMs: number | null;
  readonly dateOnly: boolean;
  readonly sourceId: string;
  readonly firstParty: boolean;
  readonly titleBoth: string;
}

const URL_STRIP_RE = /https?:\/\/\S+/gi;
const GENERIC_ROUNDUP_RE =
  /(?:^|[\s·：:\-|【\[])(?:[A-Za-z]{1,4}\s*)?(?:日报|早报|晚报|周报|周刊|月报|速览|盘点|汇总|总览|精选周刊|(?:Daily\s+(?:AI\s+)?Brief|AI\s+Daily|Weekly\s+Digest|Roundup|Recap)\b)|等多项(?:更新|发布|功能|进展|新品)|大会回顾|新品汇总/i;
const EDITION_COMPAT_SUFFIXES = new Set([
  "instruct", "preview", "thinking", "coder", "vision",
  "flash", "pro", "mini", "lite", "turbo", "plus", "max", "ultra", "air", "nano", "chat", "base",
]);
const EDITION_TIER_ALT = [...EDITION_COMPAT_SUFFIXES].join("|");
const STANDALONE_VER_RE = new RegExp(
  `(?<![a-z0-9])v(\\d+(?:\\.\\d+)+(?:-(?:[a-z0-9]{2,12})|\\s+(?:${EDITION_TIER_ALT}))?|\\d+-(?:\\d{4}|[a-z]{4,12}))(?![a-z0-9])|(?<![a-z0-9])(202\\d\\.\\d{1,2}\\.\\d{1,2})(?![a-z0-9])`,
  "gi",
);
const BARE_PRODUCT_VER_RE =
  /(?<![a-z0-9$/])([A-Za-z][A-Za-z0-9\-_]{2,})[\s\-_]+(\d+\.\d+(?:\.\d+|[a-z]\d+)?)(?![a-z0-9.%$万亿倍元分秒天年月日])/g;
const HYPHEN_INT_VER_RE =
  /(?<![a-z0-9$/])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z][A-Za-z0-9]*)+)-([1-9]\d?)(?![a-z0-9.%$万亿倍元分秒天年月日])/g;
const HYPHEN_INT_STOP_TAIL = new Set([
  "to", "of", "in", "on", "at", "by", "for", "the", "and", "or", "top", "part", "day", "week",
  "month", "year", "phase", "stage", "round", "tier", "level", "step", "rank", "series",
  "episode", "chapter", "page", "unit", "no", "num", "number", "bit", "way", "point", "track",
  "shot", "turn", "hop", "pass", "line", "node", "core", "gen", "dim", "class",
]);
const HYPHEN_INT_UNIT_AFTER_RE =
  /^\s*(?:ms|s|sec|min|hr|hours?|days?|weeks?|months?|years?|gb|tb|mb|kb|px|fps|hz|%|倍|万|亿|元|美元|天|周|月|年|小时|分钟|秒)\b/i;
const HARDWARE_SKU_RE =
  /\b(?:(?:rtx|gtx|rx|dgx|hgx|tpu|npu)\s*[- ]?(?:[a-z0-9]{2,8})|m[1-9]\s+(?:pro|max|ultra)|[abgh][123]00(?:\s*(?:sxm|pcie|ultra))?|gb[23]00|mi3[025]0x?|l40s?)\b/gi;
const THIRD_PARTY_WRAPPER_RE =
  /\b(?:powered\s+by|built\s+(?:on|with)|wrapper\s+for)\b|接入\s*[A-Z][A-Za-z0-9]|集成\s*[A-Z][A-Za-z0-9]/i;
const BARE_VER_STOP_PREFIX = new Set([
  "score", "scores", "scored", "ranked", "ranks", "top", "with", "from", "over", "under", "than",
  "about", "nearly", "almost", "around", "version", "after", "within", "for", "and", "the", "usd",
  "cny", "rmb", "hit", "hits", "per", "day", "days", "week", "weeks", "month", "months", "year",
  "years", "hour", "hours", "times", "billion", "million", "thousand", "percent", "raises",
  "raised", "valued", "worth", "down", "cuts", "cut",
]);
const HYPHEN_IDENT_RE = /(?<![a-z0-9])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+){1,4})(?![a-z0-9])/g;
const ADAPTER_REPO_RE = /(?<![a-z0-9])([a-z0-9_.-]+)\/[a-z0-9._-]+-([a-z]{4,20})(?![a-z0-9])/gi;
const ADAPTER_IGNORE_SUFFIXES = new Set(["instruct", "chat", "base", "preview", "mini", "lite", "flash", "turbo", "pro"]);

const GENERIC_MARKET_RE = /暴跌|大跌|大涨|股价|币价|财报|季报|营收|股市|市值|\bplunge[sd]?\b|\bstocks?\s+(?:drop|surge|fall)\b|\bearnings\b/i;
const GENERIC_FUNDING_RE = /融资|募资|种子轮|估值|\bipo\b|收购|并购|领投|raises?\s+\$\d|seed\s+round|series\s+[a-g]\b|funding|valuation|acquir/i;
const GENERIC_API_PRICE_RE = /API\s*定价|降价|价格.*降低|免费|price[sd]?\s+at\s+\$[\d.]+\/M/i;
const GENERIC_TEASER_RE = /或(?:将|本周|下周|即将)?发布|预告|传闻|曝光|泄露|官图公布|或于|拟于|rumor|leak|teaser|coming\s+soon|expected\s+to\s+launch/i;
const GENERIC_LISTING_RE = /(?:^|[\s，,])(?:上线|登陆|接入|上架|入驻)\s*[A-Za-z\u3400-\u9fff]|(?:上线|登陆|接入|上架)\s*(?:平台|市场|云|网关|gateway|cloud|router|arena|hub)|now\s+available\s+(?:in|on)|live\s+in\s+|support\s+for\s+|现已登陆|现已上线|已接入/i;
const GENERIC_BENCHMARK_RE = /登顶|登上|排名|榜单|得分|评测结果|基准测试|leaderboard|ranks?\s*#?\d|tops?\s+.*(?:index|arena|bench)|score[sd]?\s+\d/i;
const GENERIC_RESPONSE_RE = /回应|否认|反驳|道歉|澄清|声明回应|发声回应|respond[s]?|denies|denied|apologiz|clarif|address(?:es|ing)?\s+feedback/i;
const GENERIC_MILESTONE_RE = /订单突破|累计订单|用户突破|下载量突破|营收突破|24\s*小时.*突破|orders?\s+(?:surpass|top|hit)|milestone/i;
const GENERIC_INCIDENT_RE = /宕机|故障|漏洞|入侵|起诉|诉讼|被诉|攻击|泄漏|间谍|bug|outage|down|breach|hack|vulnerab|lawsuit|sues?\b|probe|spy|spies/i;
const GENERIC_LAUNCH_RE = /发布|推出|开源|开放权重|焕新版上市|上市|正式推出|新增|升级为|launch(?:es|ed)?|releas(?:es|ed)?|introduc(?:es|ed|ing)|unveil|announc(?:es|ed)|open[- ]sourc|now\s+live|rolling\s+out|is\s+here|meet\s+/i;
const GENERIC_REVIEW_RE = /实测|上手|体验|前端测试|评测对比|复盘|评\s*[A-Z\u3400-\u9fff]|变通方案|hands-?on|review(?:s|ed)?|tested|testing|benchmarking|workaround/i;

const JOINT_AGREEMENT_RE =
  /联合|协议|公约|联盟|倡议|共同|合作|签署|\b(?:pact|accord|coalition|joint|agreement|pledge|alliance|consortium|treaty|letter|commitments?)\b/i;

const ARXIV_URL_RE = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/gi;
const GITHUB_URL_RE = /github\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)(?:\/([^\s"'<>#?]*))?/gi;
const HF_URL_RE = /huggingface\.co\/([a-z0-9_.-]+)(?:\/([a-z0-9_.-]+))?(?:\/([a-z0-9_.-]+))?(?:\/([^\s"'<>#?]*))?/gi;

const GITHUB_NON_OWNER_SEGMENTS = new Set([
  "orgs", "topics", "features", "marketplace", "sponsors", "settings", "about", "pricing", "blog",
  "explore", "trending", "collections", "events", "search", "login", "signup", "notifications",
  "issues", "pulls", "codespaces", "apps", "enterprise", "solutions", "resources", "security",
  "customer-stories", "readme",
]);
const HF_NON_MODEL_PREFIXES = new Set([
  "blog", "posts", "docs", "collections", "organizations", "tasks", "models", "spaces",
  "datasets", "papers", "learn", "course", "pricing", "enterprise", "join", "login",
  "settings", "chat", "evaluate", "inference-endpoints",
]);
const HF_SUBRESOURCE_HEADS = new Set(["discussions", "commit", "commits", "pull", "settings"]);

function trimUrlTrail(raw: string | undefined): string {
  return (raw ?? "").replace(/[.,;:)\]]+$/, "").replace(/\/+$/, "");
}

function cleanUrlSeg(raw: string | undefined): string {
  return trimUrlTrail(raw).toLowerCase();
}

function extractArtifacts(text: string): Set<string> {
  const artifacts = new Set<string>();
  if (!text) return artifacts;

  ARXIV_URL_RE.lastIndex = 0;
  for (const m of text.matchAll(ARXIV_URL_RE)) {
    artifacts.add(`arxiv:${m[1]!.toLowerCase()}`);
  }

  GITHUB_URL_RE.lastIndex = 0;
  for (const m of text.matchAll(GITHUB_URL_RE)) {
    const owner = cleanUrlSeg(m[1]);
    const repo = cleanUrlSeg(m[2]).replace(/\.git$/, "");
    const rawRest = trimUrlTrail(m[3]);
    if (!owner || !repo || GITHUB_NON_OWNER_SEGMENTS.has(owner)) continue;
    if (!rawRest) {
      artifacts.add(`github:${owner}/${repo}`);
      continue;
    }
    const rawParts = rawRest.split("/").filter(Boolean);
    const head = (rawParts[0] ?? "").toLowerCase();
    const sub = (rawParts[1] ?? "").toLowerCase();
    if (head === "releases" && sub === "tag" && rawParts.length >= 3) {
      // Preserve full multi-segment tag and exact Git ref casing (e.g. releases/tag/release/v1 vs release/v2).
      const tag = rawParts.slice(2).join("/");
      if (tag) artifacts.add(`github-release:${owner}/${repo}@${tag}`);
    } else if ((head === "issues" || head === "pull" || head === "discussions") && /^\d+$/.test(sub)) {
      artifacts.add(`github-${head}:${owner}/${repo}#${sub}`);
    } else if (head === "commit" && /^[0-9a-f]{7,40}$/.test(sub)) {
      artifacts.add(`github-commit:${owner}/${repo}@${sub.slice(0, 12)}`);
    }
  }

  HF_URL_RE.lastIndex = 0;
  for (const m of text.matchAll(HF_URL_RE)) {
    const s1 = cleanUrlSeg(m[1]);
    const s2 = cleanUrlSeg(m[2]);
    const s3 = cleanUrlSeg(m[3]);
    const s4Head = cleanUrlSeg(m[4]).split("/")[0] ?? "";
    if (!s1 || !s2) continue;
    if (s1 === "papers" && /^\d{4}\.\d{4,5}$/.test(s2)) {
      artifacts.add(`arxiv:${s2}`);
      continue;
    }
    if (s1 === "datasets" && s3 && !HF_SUBRESOURCE_HEADS.has(s3) && !HF_SUBRESOURCE_HEADS.has(s4Head)) {
      artifacts.add(`hf-dataset:${s2}/${s3}`);
      continue;
    }
    if (s1 === "spaces" && s3 && !HF_SUBRESOURCE_HEADS.has(s3) && !HF_SUBRESOURCE_HEADS.has(s4Head)) {
      artifacts.add(`hf-space:${s2}/${s3}`);
      continue;
    }
    if (HF_NON_MODEL_PREFIXES.has(s1)) continue;
    if (s3 && HF_SUBRESOURCE_HEADS.has(s3)) continue;
    artifacts.add(`hf:${s1}/${s2}`);
  }

  return artifacts;
}

const STOPWORDS_EN = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "has", "have", "had",
  "its", "not", "but", "you", "your", "our", "out", "new", "now", "how", "why", "what", "when",
  "who", "all", "can", "will", "just", "more", "about", "into", "over", "after", "than", "also",
  "model", "models", "ai", "agent", "agents", "api", "update", "updates", "release", "launch",
  "launched", "released", "says", "said", "using", "use", "via", "today", "here", "make", "get",
  "https", "http", "com", "www", "org", "co", "news", "post",
]);

const STOPWORDS_ZH = new Set([
  "发布", "推出", "上线", "更新", "模型", "大模型", "智能体", "人工智能", "宣布", "表示", "支持",
  "功能", "版本", "系统", "平台", "技术", "产品", "公司", "全球", "最新", "正式", "开源", "研究",
  "报告", "消息", "今天", "近日", "日前", "目前", "已经", "可以", "通过", "进行", "提供", "使用",
]);

const PROPER_STOP = new Set([
  "The", "This", "That", "With", "From", "How", "Why", "What", "When", "New", "Now", "Here",
  "Meet", "Introducing", "Announcing", "Update", "Release", "Launch", "Open", "Source", "Model",
  "Agent", "Paper", "Report", "Today", "Daily", "Weekly", "First", "Best", "Free", "Live",
]);

const GENERIC_SUBJECT_WORDS = new Set([
  "报道", "普通报道", "帖子", "文章", "快讯", "新闻", "消息", "动态", "评测", "分析", "内容", "媒体", "官方", "作者",
]);

const familyReCache = new WeakMap<IndustryGroupingPack, RegExp | null>();
const researchOrgReCache = new WeakMap<IndustryGroupingPack, ReadonlyArray<readonly [string, RegExp]>>();

function productVersionRegex(pack: IndustryGroupingPack): RegExp | null {
  if (familyReCache.has(pack)) return familyReCache.get(pack)!;
  if (!pack.productFamilies.length) {
    familyReCache.set(pack, null);
    return null;
  }
  const alts = pack.productFamilies.join("|");
  const re = new RegExp(
    `(?<![a-z0-9])(${alts})[\\s\\-_]*?(?:v)?(\\d+(?:\\.\\d+)*(?:-(?:\\d{4}|[a-z]{4,12})|\\s+(?:${EDITION_TIER_ALT}))?|[mr]\\d+(?:\\.\\d+)?)(?![a-z0-9])`,
    "gi",
  );
  familyReCache.set(pack, re);
  return re;
}

function researchOrgRegexes(pack: IndustryGroupingPack): ReadonlyArray<readonly [string, RegExp]> {
  const cached = researchOrgReCache.get(pack);
  if (cached) return cached;
  const compiled = pack.researchOrgs.map((org) => {
    const escaped = org.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [org.toLowerCase(), new RegExp(`(?<![a-z])${escaped}(?![a-z])`, "i")] as const;
  });
  researchOrgReCache.set(pack, compiled);
  return compiled;
}

/**
 * Truncates `text` to at most `maxUnits` UTF-16 code units without ever cutting a surrogate pair
 * in half (eliminates lone high surrogates that cause JSON 400 errors on upstream LLM APIs).
 */
export function safeSliceCodePoints(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length === 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function isRollingUrl(url: string | null | undefined, pack: IndustryGroupingPack = GROUPING_PACK): boolean {
  if (!url) return false;
  const lower = url.trim().toLowerCase();
  return pack.rollingUrlPrefixes.some((prefix) => {
    const p = prefix.toLowerCase().replace(/\/$/, "");
    return lower === p || lower.startsWith(`${p}/`) || lower.startsWith(`${p}?`) || lower.startsWith(`${p}#`);
  });
}

export function normalizedFactKey(frame: SignatureInput["factFrame"]): string {
  if (!frame) return "";
  const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, "");
  return `${norm(frame.subject)}|${norm(frame.action)}|${norm(frame.object)}`;
}

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function normFamily(raw: string, pack: IndustryGroupingPack): string {
  const s = raw.toLowerCase().trim().replace(/[\s_]+/g, "-");
  return pack.familyAliases?.[s] ?? s;
}

function extractProductVersions(
  text: string,
  pack: IndustryGroupingPack,
  hasAnyEntity: boolean,
): { pvs: Map<string, Set<string>>; standalone: Set<string> } {
  const pvs = new Map<string, Set<string>>();
  const re = productVersionRegex(pack);
  const ambiguous = new Set(pack.ambiguousBareFamilies ?? []);
  if (re && text) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const fam = normFamily(m[1]!, pack);
      const ver = m[2]!.toLowerCase().trim().replace(/\s+/g, "-");
      // Never treat bare 4-digit calendar years (e.g. "Product 2026") as product version numbers.
      if (/^(?:19|20)\d{2}$/.test(ver)) continue;
      if (ambiguous.has(fam) && (ver === "1" || ver === "2" || ver === "3") && !hasAnyEntity) continue;
      let set = pvs.get(fam);
      if (!set) { set = new Set(); pvs.set(fam, set); }
      set.add(ver);
    }
  }
  const standalone = new Set<string>();
  if (text) {
    STANDALONE_VER_RE.lastIndex = 0;
    for (const m of text.matchAll(STANDALONE_VER_RE)) {
      const val = (m[1] ?? m[2] ?? "").toLowerCase().trim().replace(/\s+/g, "-");
      if (val) standalone.add(val);
    }
  }
  return { pvs, standalone };
}

function extractPrimarySubjects(item: SignatureInput, titleNoUrl: string, pack: IndustryGroupingPack): Set<string> {
  const subStr = String(item.factFrame?.subject ?? "").trim();
  const primary = new Set<string>();
  if (subStr) {
    for (const { id, pattern } of pack.entities) {
      if (pattern.test(subStr)) primary.add(id);
    }
    if (primary.size === 0) {
      const clean = subStr.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, "");
      if (clean.length >= 2 && !GENERIC_SUBJECT_WORDS.has(clean)) {
        primary.add(`raw:${clean.slice(0, 24)}`);
      }
    }
  }
  if (primary.size === 0) {
    const head = titleNoUrl.slice(0, 35);
    for (const { id, pattern } of pack.entities) {
      if (pattern.test(head)) primary.add(id);
    }
    const powered = /^\s*([A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+)?)\s+(?:powered\s+by|built\s+(?:on|with)|launches|releases|announces|unveils)/.exec(titleNoUrl);
    if (powered) {
      const rawName = powered[1]!;
      const cand = rawName.toLowerCase().replace(/\s+/g, "");
      if (cand.length >= 3 && !pack.entities.some(({ pattern }) => pattern.test(rawName))) {
        primary.clear();
        primary.add(`raw:${cand}`);
      }
    }
  }
  return primary;
}

function classifyAction(item: SignatureInput, titleNoUrl: string, isRoundup: boolean): ActionClass {
  if (isRoundup) return "ROUNDUP";
  const fAct = String(item.factFrame?.action ?? "").trim();
  if (
    GENERIC_MARKET_RE.test(`${titleNoUrl} ${fAct}`)
    && !GENERIC_API_PRICE_RE.test(titleNoUrl)
    && !GENERIC_FUNDING_RE.test(`${titleNoUrl} ${fAct}`)
  ) return "MARKET";
  if (fAct) {
    if (GENERIC_BENCHMARK_RE.test(fAct)) return "BENCHMARK";
    if (GENERIC_LISTING_RE.test(fAct) && !/发布|开源|推出/.test(fAct)) return "LISTING";
    if (GENERIC_RESPONSE_RE.test(fAct)) return "RESPONSE";
    if (GENERIC_TEASER_RE.test(fAct)) return "TEASER";
    if (GENERIC_REVIEW_RE.test(fAct) && !GENERIC_LAUNCH_RE.test(fAct)) return "REVIEW";
    if (GENERIC_INCIDENT_RE.test(fAct)) return "INCIDENT";
    if (GENERIC_LAUNCH_RE.test(fAct)) return "LAUNCH";
  }
  if (GENERIC_TEASER_RE.test(titleNoUrl)) return "TEASER";
  if (GENERIC_BENCHMARK_RE.test(titleNoUrl)) return "BENCHMARK";
  if (GENERIC_LISTING_RE.test(titleNoUrl) && !/发布|推出|开源|launch|release/i.test(titleNoUrl)) return "LISTING";
  if (GENERIC_RESPONSE_RE.test(titleNoUrl)) return "RESPONSE";
  if (GENERIC_MILESTONE_RE.test(titleNoUrl)) return "MILESTONE";
  if (GENERIC_INCIDENT_RE.test(titleNoUrl)) return "INCIDENT";
  if (GENERIC_LAUNCH_RE.test(titleNoUrl)) return "LAUNCH";
  if (GENERIC_REVIEW_RE.test(titleNoUrl)) return "REVIEW";
  return "OTHER";
}

function zhBigrams(text: string): Set<string> {
  const out = new Set<string>();
  const segments = text.replace(/[^\u3400-\u9fff]+/g, " ").trim().split(/\s+/);
  for (const seg of segments) {
    if (seg.length < 2) continue;
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOPWORDS_ZH.has(bg)) out.add(`Z:${bg}`);
    }
  }
  return out;
}

function extractEnWordTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9][a-z0-9.\-_]{1,30}/g)) {
    const w = m[0]!.replace(/^[.\-_]+|[.\-_]+$/g, "");
    if (w.length >= 2 && !STOPWORDS_EN.has(w) && !/^\d+$/.test(w)) out.add(`W:${w}`);
  }
  return out;
}

export function extractSignature(item: SignatureInput, pack: IndustryGroupingPack = GROUPING_PACK): CanonicalSignature {
  const titleOrig = item.title ?? "";
  const titleZh = item.titleZh ?? "";
  const summary = item.summaryZh ?? item.bodyHead ?? "";
  const url = item.url ?? "";

  const titleBoth = `${titleOrig} ${titleZh}`.trim();
  const titleNoUrl = titleBoth.replace(URL_STRIP_RE, " ");
  const summaryShort = safeSliceCodePoints(summary, 260).replace(URL_STRIP_RE, " ");
  const fullShort = `${titleNoUrl} ${summaryShort}`.trim();

  const entities = new Set<string>(item.subjects ?? []);
  for (const { id, pattern } of pack.entities) {
    if (pattern.test(titleNoUrl)) entities.add(id);
  }
  if (entities.size === 0 && summaryShort) {
    const headSum = safeSliceCodePoints(summaryShort, 200);
    for (const { id, pattern } of pack.entities) {
      if (pattern.test(headSum)) entities.add(id);
    }
  }

  const objStr = String(item.factFrame?.object ?? "").toLowerCase().trim();
  const ffPair = `${item.factFrame?.subject ?? ""} ${item.factFrame?.object ?? ""}`.trim();
  const primarySubjects = extractPrimarySubjects(item, titleNoUrl, pack);

  // What the report says, never who posts it: an employee's account name states their team ("Anthropic，Claude Code"),
  // and reading it as the post's subject set every report of a launch apart from the one that employee posted.
  const surfaces = new Set<string>();
  const surfaceText = `${titleNoUrl} ${objStr}`;
  for (const rawRe of pack.hostSurfaces) {
    const flags = rawRe.flags.includes("g") ? rawRe.flags : `${rawRe.flags}g`;
    const re = new RegExp(rawRe.source, flags);
    for (const m of surfaceText.matchAll(re)) {
      const hit = (m[1] ?? m[0] ?? "").toLowerCase().replace(/\s+/g, " ").trim();
      if (hit) surfaces.add(hit);
    }
  }

  const hardwareSkus = new Set<string>();
  HARDWARE_SKU_RE.lastIndex = 0;
  for (const m of titleNoUrl.matchAll(HARDWARE_SKU_RE)) {
    const sku = m[0]!.toLowerCase().replace(/[\s\-]+/g, " ").trim();
    if (sku) hardwareSkus.add(sku);
  }

  const factObjTokens = new Set<string>();
  for (const m of objStr.matchAll(/[a-z0-9][a-z0-9.\-_]{1,24}/g)) {
    const w = m[0]!;
    if (!STOPWORDS_EN.has(w) && !/^\d+$/.test(w)) factObjTokens.add(w);
  }

  const adapterSeries = new Set<string>();
  ADAPTER_REPO_RE.lastIndex = 0;
  for (const m of titleNoUrl.matchAll(ADAPTER_REPO_RE)) {
    const suf = m[2]!.toLowerCase();
    if (!ADAPTER_IGNORE_SUFFIXES.has(suf)) adapterSeries.add(`${m[1]!.toLowerCase()}:${suf}`);
  }

  const hasEnt = entities.size > 0;
  const { pvs: titlePvs, standalone: titleSver } = extractProductVersions(`${titleNoUrl} ${ffPair}`.trim(), pack, hasEnt);
  const { pvs: objPvs } = extractProductVersions(objStr, pack, hasEnt);
  const { pvs: sumPvs, standalone: sumSver } = extractProductVersions(safeSliceCodePoints(summaryShort, 220), pack, hasEnt);
  const pvs = new Map<string, Set<string>>();
  for (const [k, vs] of titlePvs) pvs.set(k, new Set(vs));
  for (const [k, vs] of sumPvs) if (!pvs.has(k)) pvs.set(k, new Set(vs));
  const standaloneVers = new Set<string>(titleSver.size > 0 ? titleSver : sumSver);

  const bareProductVers = new Map<string, Set<string>>();
  BARE_PRODUCT_VER_RE.lastIndex = 0;
  for (const m of titleNoUrl.matchAll(BARE_PRODUCT_VER_RE)) {
    const prod = m[1]!.toLowerCase();
    const ver = m[2]!.toLowerCase();
    if (BARE_VER_STOP_PREFIX.has(prod)) continue;
    const parts = ver.split(".");
    if (parts.length === 2 && Number(parts[0]) >= 2020) continue;
    let set = bareProductVers.get(prod);
    if (!set) { set = new Set(); bareProductVers.set(prod, set); }
    set.add(ver);
  }
  HYPHEN_INT_VER_RE.lastIndex = 0;
  for (const m of titleNoUrl.matchAll(HYPHEN_INT_VER_RE)) {
    const prod = m[1]!.toLowerCase();
    const ver = m[2]!.toLowerCase();
    const segs = prod.split("-");
    const tail = segs[segs.length - 1]!;
    if (BARE_VER_STOP_PREFIX.has(segs[0]!) || BARE_VER_STOP_PREFIX.has(tail) || HYPHEN_INT_STOP_TAIL.has(tail)) continue;
    if (segs.every((s) => s.length === 1)) continue;
    const after = titleNoUrl.slice((m.index ?? 0) + m[0]!.length);
    if (HYPHEN_INT_UNIT_AFTER_RE.test(after)) continue;
    let set = bareProductVers.get(prod);
    if (!set) { set = new Set(); bareProductVers.set(prod, set); }
    set.add(ver);
  }

  const namedModels = new Set<string>();
  HYPHEN_IDENT_RE.lastIndex = 0;
  for (const m of titleNoUrl.matchAll(HYPHEN_IDENT_RE)) {
    if (m[1]!.length >= 5) namedModels.add(m[1]!.toLowerCase());
  }

  const benchmarks = new Set<string>();
  const titleBenchmarks = new Set<string>();
  for (const { id, pattern } of pack.benchmarks) {
    if (pattern.test(fullShort)) benchmarks.add(id);
    if (pattern.test(titleNoUrl)) titleBenchmarks.add(id);
  }

  const researchOrgs = new Set<string>();
  for (const [org, re] of researchOrgRegexes(pack)) {
    if (re.test(titleNoUrl)) researchOrgs.add(org);
  }

  let isRoundup = item.scope === "composite" || GENERIC_ROUNDUP_RE.test(titleNoUrl);
  // Count roundup delimiters per language track via Math.max: prevents bilingual concatenation double-counting (1+1=2)
  // while preserving roundup separators present only in the original title when translated into Chinese.
  const origNoUrl = titleOrig.replace(URL_STRIP_RE, " ");
  const zhNoUrl = titleZh.replace(URL_STRIP_RE, " ");
  const slashCount = Math.max((origNoUrl.match(/\//g) ?? []).length, (zhNoUrl.match(/\//g) ?? []).length);
  if (slashCount >= 2 && entities.size >= 3 && adapterSeries.size === 0) isRoundup = true;
  const semiCount = Math.max(
    origNoUrl.length <= 120 ? (origNoUrl.match(/；/g) ?? []).length : 0,
    (zhNoUrl.match(/；/g) ?? []).length,
  );
  if (
    semiCount >= 2
    || (
      entities.size >= 4
      && /announce|updates|launches|盘点|汇总|评测结果|基准测试/i.test(titleNoUrl)
      && !JOINT_AGREEMENT_RE.test(titleNoUrl)
    )
  ) {
    isRoundup = true;
  }

  const action = classifyAction(item, titleNoUrl, isRoundup);

  const artifacts = extractArtifacts(`${url} ${item.bodyHead ?? ""}`);

  const tweetRefs = new Set<string>();
  if (item.xPost?.tweetId) tweetRefs.add(String(item.xPost.tweetId));
  if (item.xPost?.replyTo) tweetRefs.add(String(item.xPost.replyTo));
  if (item.xPost?.quotedTweetId) tweetRefs.add(String(item.xPost.quotedTweetId));

  const slotTokens = new Set<string>();
  for (const e of entities) slotTokens.add(`E:${e}`);
  for (const [fam, vs] of pvs) {
    slotTokens.add(`P:${fam}`);
    for (const v of vs) slotTokens.add(`PV:${fam}=${v}`);
  }
  for (const b of benchmarks) slotTokens.add(`B:${b}`);
  for (const a of artifacts) slotTokens.add(`A:${a}`);
  for (const ad of adapterSeries) slotTokens.add(`AD:${ad}`);

  const rawProper = new Set<string>();
  for (const m of titleNoUrl.matchAll(/\b([A-Z][a-zA-Z0-9]{3,})\b/g)) {
    const w = m[1]!;
    if (PROPER_STOP.has(w)) continue;
    if (pack.entities.some(({ pattern }) => pattern.test(w))) continue;
    rawProper.add(w.toLowerCase());
  }

  const titleEn = extractEnWordTokens(titleNoUrl);
  const enTokens = new Set<string>([...titleEn, ...extractEnWordTokens(fullShort)]);
  const titleZhToks = zhBigrams(`${titleZh} ${titleOrig}`);
  const zhTokens = new Set<string>([...titleZhToks, ...zhBigrams(safeSliceCodePoints(summaryShort, 120))]);
  const coreTokens = new Set<string>([...slotTokens, ...titleEn, ...titleZhToks]);

  const effMs = toMs(item.publishedAt) ?? toMs(item.discoveredAt);
  const dateOnly = !!item.publicationTime && !item.publicationTime.includes("T");

  return {
    id: item.id,
    entities,
    primarySubjects,
    surfaces,
    hardwareSkus,
    factObjTokens,
    rawProper,
    titlePvs,
    objPvs,
    bareProductVers,
    standaloneVers,
    namedModels,
    adapterSeries,
    titleBenchmarks,
    researchOrgs,
    isRoundup,
    action,
    artifacts,
    tweetRefs,
    slotTokens,
    titleEn,
    titleZh: titleZhToks,
    enTokens,
    zhTokens,
    coreTokens,
    effMs,
    dateOnly,
    sourceId: item.sourceId ?? "",
    firstParty: Boolean(item.firstParty),
    titleBoth: titleNoUrl,
  };
}

export function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) return true;
  return false;
}

function verCompatible(v1: string, v2: string, dtDays: number | null): boolean {
  const n1 = v1.replace(/\.0+$/, "");
  const n2 = v2.replace(/\.0+$/, "");
  if (n1 === n2) return true;
  for (const [short, full] of [[n1, n2], [n2, n1]] as const) {
    if (full.startsWith(`${short}-`)) {
      const suf = full.slice(short.length + 1);
      if (/^\d+$/.test(short) && /^\d{4}$/.test(suf) && (dtDays === null || dtDays <= 10.0)) {
        return true;
      }
      // Space-vs-hyphen tier notation (e.g. "V4.1 Flash" -> "4.1" vs "V4.1-Flash" -> "4.1-flash",
      // or "V2.6" series vs "V2.6-Pro"); distinct tier suffixes ("4.1-pro" vs "4.1-flash") still conflict.
      if (/^\d+(?:\.\d+)*$/.test(short) && EDITION_COMPAT_SUFFIXES.has(suf)) {
        return true;
      }
    }
  }
  return false;
}

function anyVerCompatible(va: ReadonlySet<string>, vb: ReadonlySet<string>, dtDays: number | null): boolean {
  for (const x of va) for (const y of vb) if (verCompatible(x, y, dtDays)) return true;
  return false;
}

const LAUNCH_CONTRASTS = new Set<ActionClass>(["TEASER", "LISTING", "REVIEW", "RESPONSE", "MILESTONE", "BENCHMARK"]);

function normSubjectTag(tag: string): string {
  return (tag.startsWith("raw:") ? tag.slice(4) : tag).replace(/[-_\s]+/g, "");
}

/** The country that qualifies an institution's name, in either language: what stands before the shared part ("英国", "日本政府", "uk"). */
const SUBJECT_COUNTRIES = [
  /^(?:英国|英國|(?:uk|unitedkingdom|british|britain)$)/, /^(?:美国|美國|(?:us|usa|unitedstates|american?)$)/, /^(?:日本|(?:japan|japanese)$)/,
  /^(?:韩国|韓國|南韩|南韓|(?:korea|korean|southkorea|southkorean|republicofkorea)$)/, /^(?:中国|中國|(?:china|chinese)$)/, /^(?:加拿大|(?:canada|canadian)$)/,
  /^(?:新加坡|singapore$)/, /^(?:法国|法國|(?:france|french)$)/, /^(?:德国|德國|(?:germany|german)$)/, /^(?:印度(?!尼)|(?:india|indian)$)/,
  /^(?:澳大利亚|澳大利亞|澳洲|(?:australia|australian)$)/, /^(?:肯尼亚|肯亞|kenya$)/, /^(?:欧盟|歐盟|欧洲|歐洲|(?:eu|european|europeanunion)$)/,
];

/** Whether `to` holds a distinctive (>= 8 letters) part of `from`, unless what stands before it names another country in each. */
function sharesInstitution(from: string, to: string): boolean {
  return (from.match(/[a-z]{8,}/g) ?? []).some((stem) => {
    if (!to.includes(stem)) return false;
    const [a, b] = [from, to].map((name) => {
      const qualifier = name.slice(0, name.indexOf(stem)).replace(/^the|governments?$/g, "");
      return SUBJECT_COUNTRIES.findIndex((country) => country.test(qualifier));
    });
    return a === -1 || b === -1 || a === b;
  });
}

function subjectsCompatible(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (setsIntersect(a, b)) return true;
  for (const x of a) {
    const nx = normSubjectTag(x);
    if (nx.length < 3) continue;
    for (const y of b) {
      const ny = normSubjectTag(y);
      if (ny.length < 3) continue;
      if (nx === ny) return true;
      const [short, long] = nx.length <= ny.length ? [nx, ny] : [ny, nx];
      if (short.length >= 6 && long.startsWith(short)) return true;
      // Bilingual alias sharing a distinctive >= 8-char ASCII institution/org stem (e.g. "英国aisecurityinstitute" vs "ukaisecurityinstitute").
      // Either side may hold the other's stem, so arrival order does not matter; two countries' institutes of one name stay apart.
      if (sharesInstitution(nx, ny) || sharesInstitution(ny, nx)) return true;
    }
  }
  return false;
}

function hasSharedExactModel(sa: CanonicalSignature, sb: CanonicalSignature, dtDays: number | null): boolean {
  for (const [prod, va] of sa.bareProductVers) {
    const vb = sb.bareProductVers.get(prod);
    if (vb && va.size > 0 && vb.size > 0 && anyVerCompatible(va, vb, dtDays)) return true;
  }
  for (const m of sa.namedModels) {
    if (!sb.namedModels.has(m)) continue;
    const hyphenCount = (m.match(/-/g) ?? []).length;
    if (m.includes(".") || hyphenCount >= 2) return true;
  }
  for (const p of sa.rawProper) {
    if (sb.rawProper.has(p) && p.length >= 4 && /[a-z]/.test(p) && /\d/.test(p)) return true;
  }
  return false;
}

/**
 * Strictly symmetric Cannot-Link hard-conflict guard:
 *   hardConflictCheck(a, b).level === hardConflictCheck(b, a).level
 */
export function hardConflictCheck(sa: CanonicalSignature, sb: CanonicalSignature): { level: ConflictLevel; reason: string | null } {
  if (sa.isRoundup !== sb.isRoundup) return { level: "HARD_M", reason: "roundup_asymmetry" };
  if (sa.isRoundup && sb.isRoundup && sa.sourceId !== sb.sourceId) return { level: "HARD_M", reason: "both_roundup" };

  const dtDays = sa.effMs !== null && sb.effMs !== null ? Math.abs(sa.effMs - sb.effMs) / 86_400_000 : null;
  if (dtDays !== null && dtDays > 60.0) return { level: "HARD_D", reason: `date_gap_${Math.round(dtDays)}d` };

  const sharedAdapter = setsIntersect(sa.adapterSeries, sb.adapterSeries);
  if (!sharedAdapter) {
    for (const [fam, va] of sa.titlePvs) {
      const vb = sb.titlePvs.get(fam);
      if (vb && va.size > 0 && vb.size > 0 && !anyVerCompatible(va, vb, dtDays)) {
        return { level: "HARD_D", reason: `version_conflict:${fam}` };
      }
    }
    for (const [prod, va] of sa.bareProductVers) {
      const vb = sb.bareProductVers.get(prod);
      if (vb && va.size > 0 && vb.size > 0 && !anyVerCompatible(va, vb, dtDays)) {
        return { level: "HARD_D", reason: `bare_version_conflict:${prod}` };
      }
    }
    if (sa.standaloneVers.size > 0 && sb.standaloneVers.size > 0 && !anyVerCompatible(sa.standaloneVers, sb.standaloneVers, dtDays)) {
      return { level: "HARD_D", reason: "standalone_ver_conflict" };
    }
    const taLower = sa.titleBoth.toLowerCase();
    const tbLower = sb.titleBoth.toLowerCase();
    for (const ma of sa.namedModels) {
      for (const mb of sb.namedModels) {
        if (ma !== mb && (ma.startsWith(`${mb}-`) || mb.startsWith(`${ma}-`))) {
          const suf = ma.startsWith(`${mb}-`) ? ma.slice(mb.length + 1) : mb.slice(ma.length + 1);
          const longer = ma.length > mb.length ? ma : mb;
          if (!taLower.includes(longer) || !tbLower.includes(longer)) {
            if (/^\d{4}$/.test(suf) && (dtDays === null || dtDays > 10.0)) {
              return { level: "HARD_D", reason: `dated_model_conflict:${ma}!=${mb}` };
            }
            if (/^[a-z]{5,12}$/.test(suf) && !EDITION_COMPAT_SUFFIXES.has(suf)) {
              return { level: "HARD_D", reason: `edition_suffix_conflict:${ma}!=${mb}` };
            }
          }
        }
      }
    }
  }

  if (sa.titleBenchmarks.size > 0 && sb.titleBenchmarks.size > 0 && !setsIntersect(sa.titleBenchmarks, sb.titleBenchmarks)) {
    return { level: "HARD_D", reason: "benchmark_conflict" };
  }
  if (sa.researchOrgs.size > 0 && sb.researchOrgs.size > 0 && !setsIntersect(sa.researchOrgs, sb.researchOrgs)) {
    return { level: "HARD_D", reason: "research_org_conflict" };
  }

  const aa = sa.action;
  const ab = sb.action;
  if ((aa === "MARKET") !== (ab === "MARKET")) {
    return { level: "DIFF_OCC", reason: `market_vs_event:${aa}_vs_${ab}` };
  }

  // Distinct single-entity subjects with zero entity/artifact/proper-noun overlap and <2 shared English title words
  // (e.g. "Anthropic cuts API price 50%" vs "OpenAI cuts API price 50%", preserving brand-rename bridges like Cursor/Grok Build).
  if (
    sa.entities.size === 1 && sb.entities.size === 1
    && !setsIntersect(sa.entities, sb.entities)
    && sa.primarySubjects.size === 1 && sb.primarySubjects.size === 1
    && !setsIntersect(sa.primarySubjects, sb.primarySubjects)
    && !setsIntersect(sa.artifacts, sb.artifacts)
    && !setsIntersect(sa.rawProper, sb.rawProper)
  ) {
    let sharedTitleEn = 0;
    for (const w of sa.titleEn) if (sb.titleEn.has(w) && ++sharedTitleEn >= 2) break;
    if (sharedTitleEn < 2) {
      return { level: "HARD_D", reason: "distinct_single_entity_subject" };
    }
  }

  if (aa === "LAUNCH" && ab === "LAUNCH") {
    let sharedObjPv = false;
    for (const [fam, va] of sa.objPvs) {
      const vb = sb.objPvs.get(fam);
      if (vb && setsIntersect(va, vb)) { sharedObjPv = true; break; }
    }
    const hasRawSubj = [...sa.primarySubjects, ...sb.primarySubjects].some((x) => x.startsWith("raw:"));
    const hasWrapper = THIRD_PARTY_WRAPPER_RE.test(sa.titleBoth) || THIRD_PARTY_WRAPPER_RE.test(sb.titleBoth);
    const sharedExactModel = !hasWrapper && hasSharedExactModel(sa, sb, dtDays);
    if (
      sa.primarySubjects.size > 0 && sb.primarySubjects.size > 0
      && !subjectsCompatible(sa.primarySubjects, sb.primarySubjects)
      && !setsIntersect(sa.artifacts, sb.artifacts)
      && !sharedExactModel
      && hasRawSubj
    ) {
      if (sharedObjPv) return { level: "DIFF_OCC", reason: "ecosystem_launch_same_obj" };
      return { level: "DIFF_OCC", reason: "distinct_launch_subject" };
    }
    const sharedPv = hasSharedSpecificSlot(sa, sb, ["PV:"]);
    if (
      sa.factObjTokens.size > 0 && sb.factObjTokens.size > 0
      && sa.factObjTokens.size <= 3 && sb.factObjTokens.size <= 3
      && !setsIntersect(sa.factObjTokens, sb.factObjTokens)
      && !sharedPv && !sharedAdapter
    ) {
      return { level: "DIFF_OCC", reason: "disjoint_fact_object" };
    }
  }

  if ((aa === "LAUNCH" && ab === "LAUNCH") || (aa === "LISTING" && ab === "LISTING")) {
    const sharedPv = hasSharedSpecificSlot(sa, sb, ["PV:"]);
    const surfacesDiffer = sa.surfaces.size !== sb.surfaces.size || [...sa.surfaces].some((x) => !sb.surfaces.has(x));
    if (surfacesDiffer && (sa.surfaces.size > 0 || sb.surfaces.size > 0)) {
      if ((sa.surfaces.size > 0 && sb.surfaces.size > 0 && !setsIntersect(sa.surfaces, sb.surfaces)) || sharedPv) {
        return { level: "DIFF_OCC", reason: "host_surface_conflict" };
      }
    }
  }

  if (dtDays !== null && dtDays > 21.0) {
    return { level: "DIFF_OCC", reason: `fact_date_gap_${Math.round(dtDays)}d` };
  }
  if ((aa === "LAUNCH" && LAUNCH_CONTRASTS.has(ab)) || (ab === "LAUNCH" && LAUNCH_CONTRASTS.has(aa))) {
    return { level: "DIFF_OCC", reason: `action_contrast:${aa}_vs_${ab}` };
  }
  if (aa === "REVIEW" && ab === "REVIEW" && !sa.firstParty && !sb.firstParty && sa.sourceId !== sb.sourceId) {
    return { level: "DIFF_OCC", reason: "independent_reviews" };
  }

  return { level: null, reason: null };
}

export function hasSharedSpecificSlot(
  sa: CanonicalSignature,
  sb: CanonicalSignature,
  prefixes: readonly string[] = ["PV:", "AD:", "A:"],
): boolean {
  const [small, big] = sa.slotTokens.size <= sb.slotTokens.size ? [sa.slotTokens, sb.slotTokens] : [sb.slotTokens, sa.slotTokens];
  for (const t of small) {
    if (prefixes.some((p) => t.startsWith(p)) && big.has(t)) return true;
  }
  return false;
}

export function idfPrior(tok: string): number {
  if (tok.startsWith("PV:") || tok.startsWith("AD:") || tok.startsWith("A:")) return 6.5;
  if (tok.startsWith("B:")) return 6.0;
  if (tok.startsWith("P:")) return 4.5;
  if (tok.startsWith("E:")) return 3.0;
  return 4.5;
}

function chanCos(
  ta: ReadonlySet<string>,
  tb: ReadonlySet<string>,
  idfFn: (tok: string) => number,
  boostPv: boolean,
): number {
  if (ta.size === 0 || tb.size === 0) return 0;
  const weight = (t: string) => {
    const b = idfFn(t);
    if (!boostPv) return b;
    if (t.startsWith("PV:") || t.startsWith("AD:") || t.startsWith("A:")) return b * 2.5;
    if (t.startsWith("B:") || t.startsWith("P:")) return b * 1.8;
    return b;
  };
  let dot = 0;
  let naSq = 0;
  let nbSq = 0;
  for (const t of ta) {
    const w = weight(t);
    const w2 = w * w;
    naSq += w2;
    if (tb.has(t)) dot += w2;
  }
  if (dot === 0) return 0;
  for (const t of tb) {
    const w = weight(t);
    nbSq += w * w;
  }
  return naSq > 0 && nbSq > 0 ? dot / Math.sqrt(naSq * nbSq) : 0;
}

/** Three-channel L2-normalized bilingual similarity (EN, ZH, structured slots). */
export function bilingualSim(
  sa: CanonicalSignature,
  sb: CanonicalSignature,
  idfFn: (tok: string) => number = idfPrior,
): number {
  const sEn = chanCos(sa.enTokens, sb.enTokens, idfFn, false);
  const sZh = chanCos(sa.zhTokens, sb.zhTokens, idfFn, false);
  const sSlot = chanCos(sa.slotTokens, sb.slotTokens, idfFn, true);
  const lex = Math.max(sEn, sZh);
  return sSlot > 0 && lex > 0 ? 0.60 * lex + 0.40 * sSlot : Math.max(lex * 0.85, sSlot * 0.75);
}
