// Numbers in written Chinese copy held against the original: amounts off by a power of ten, numbers the original
// does not have, a number written twice in a row. Each is named with what the original says, for the one call that
// mends them (analyze.ts, mendFigures).
import { sql } from "../db.ts";
import type { FollowUp } from "../lib/alerts.ts";
import { listedCondition } from "../publication/scope.ts";
import { COPY_FIELDS, type ReaderCopy } from "./wording.ts";

const UNITS: Record<string, number> = {
  k: 1e3, thousand: 1e3, 万: 1e4, m: 1e6, mn: 1e6, million: 1e6, 亿: 1e8, b: 1e9, bn: 1e9, billion: 1e9, 万亿: 1e12, t: 1e12, tn: 1e12, trillion: 1e12,
};
const WORDS: Record<string, number> = { half: 0.5, a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

const DIGITS = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
const UNIT = String.raw`(?:\s*(?:\+|-plus|[多余]))?[\s-]*(万亿|亿|万|trillion|tn|t|billion|bn|b|million|mn|m|thousand|k)(?![a-z])`;
/** A number with its unit; the first of a range takes the unit after the second ("$80–100 billion", “800–1000 亿”). */
const NUMBER = new RegExp(String.raw`(?<![\d.])(${DIGITS})(?:${UNIT}|(?=\s*(?:[-–—~～至到]|to\b)\s*[$¥€£]?\s*${DIGITS}${UNIT})|)`, "gi");
const SCALE = String.raw`[\s-]+(thousand|million|billion|trillion)\b`;
/** "half a billion", "six billion", and the first of "one to two billion". */
const SPELLED = new RegExp(String.raw`\b(${Object.keys(WORDS).join("|")})(?:(?:[\s-]+an?)?${SCALE}|(?=\s+(?:to|or)\s+(?:${Object.keys(WORDS).join("|")})${SCALE}))`, "gi");
const REPEATED = /(?<![\d.,])(\d[\d.]*\d)\s+\1(?![\d.,]*\d)/g;
/** Month names are words in English, so a Chinese month is not looked for. */
const MONTH = /^\s*(?:[-–—~～至到、]\s*\d+\s*)?月/;

interface Figure { written: string; digits: string; unit: string | null; value: number; at: number }

function figuresIn(text: string): Figure[] {
  return [...text.matchAll(NUMBER)].map((m) => {
    const unit = (m[2] ?? m[3])?.toLowerCase() ?? null;
    const digits = m[1]!.replaceAll(",", "");
    return { written: m[2] ? m[0] : m[1]!, digits, unit, value: Number(digits) * (unit ? UNITS[unit]! : 1), at: m.index };
  });
}

/** What the original has: its amounts, and its text with addresses also read as words (introducing-gpt-5-2 → gpt 5.2). */
export interface OriginalFigures { text: string; amounts: Array<{ written: string; value: number; unit: string | null }> }

export function originalFigures(original: string): OriginalFigures {
  const addresses = (original.match(/https?:\/\/[^\s<>"'）]+/g) ?? []).map((url) => url.replace(/(?<=\d)-(?=\d)/g, ".").replaceAll("-", " "));
  const text = [original, ...addresses].join("\n").replace(/(?<=\d),(?=\d{3})/g, "");
  const spelled = [...text.matchAll(SPELLED)].map((m) => {
    const unit = (m[2] ?? m[3])!.toLowerCase();
    return { written: m[0], value: WORDS[m[1]!.toLowerCase()]! * UNITS[unit]!, unit };
  });
  return { text, amounts: [...figuresIn(text), ...spelled] };
}

const inYi = (f: { unit: string | null }) => f.unit === "亿" || f.unit === "万亿";
/** Rounding in translation (“约 72 亿” for 7.24 billion) is no error. */
const sameAmount = (a: number, b: number) => Math.abs(a - b) <= 0.02 * Math.max(a, b);

function borneOut(f: Figure, original: OriginalFigures): boolean {
  if (f.unit && original.amounts.some((o) => sameAmount(o.value, f.value))) return true;
  if (inYi(f)) return f.value === 0;
  // 63.20 and 63.2, 2.0 and 2 are one number.
  const [whole, decimals = ""] = f.digits.split(".");
  const kept = decimals.replace(/0+$/, "");
  // A whole number is not the one inside a decimal: 17 is neither 17.5 nor 0.17. It can lead a version (15.0.22).
  return new RegExp(kept ? String.raw`(?<!\d)${whole}\.${kept}0*(?!\d)` : String.raw`(?<!\d|\d\.)${whole}(?:\.0+)?(?!\d|\.\d+(?![.\d]))`).test(original.text);
}

const chineseAmount = (value: number) => (value >= 1e12 ? `${Number((value / 1e12).toPrecision(6))} 万亿` : `${Number((value / 1e8).toPrecision(6))} 亿`);

/** The original's amounts with the same digits and another number of zeros: what a slipped unit was meant to say. */
function slipped(f: Figure, original: OriginalFigures): string[] {
  const near = original.amounts.filter((o) => o.unit && o.value > 0 && [1, 2, 3, 4].some((n) => sameAmount(o.value * 10 ** n, f.value) || sameAmount(o.value, f.value * 10 ** n)));
  return [...new Map(near.map((o) => [o.value, `“${o.written}”，即 ${chineseAmount(o.value)}`])).values()].slice(0, 3);
}

export interface FigureProblem { field: keyof ReaderCopy; digits: string; unit: string | null; text: string }

/**
 * The numbers of a copy to be mended, each as a line the model can act on. A number written twice in a row is one in
 * any title. A selected candidate is also held against the original: every amount in 亿 or 万亿, and every number of
 * two or more digits in the title (万 is left out: it renders K, "megapixel" and the like, not only a number).
 */
export function figureProblems(copy: ReaderCopy, original: OriginalFigures, selected: boolean): FigureProblem[] {
  const problems: FigureProblem[] = [];
  for (const [field, name] of COPY_FIELDS) {
    const text = copy[field];
    if (!text) continue;
    const around = (at: number, length: number) => `“${text.slice(Math.max(0, at - 8), at + length + 8)}”`;
    if (field === "titleZh") {
      for (const m of text.matchAll(REPEATED)) problems.push({ field, digits: m[1]!, unit: null, text: `${name}把“${m[1]}”连写了两遍（${around(m.index, m[0].length)}）：只留一个` });
    }
    if (!selected) continue;
    for (const f of figuresIn(text)) {
      const checked = inYi(f) || (field === "titleZh" && f.unit !== "万" && f.digits.replace(".", "").length > 1 && !MONTH.test(text.slice(f.at + f.written.length)));
      if (!checked || borneOut(f, original)) continue;
      const meant = inYi(f) ? slipped(f, original) : [];
      problems.push({
        field, digits: f.digits, unit: f.unit,
        text: `${name}里的“${f.written}”（${around(f.at, f.written.length)}）和原文对不上：${meant.length ? `原文写的是${meant.join("；")}` : "原文里没有这个数"}`,
      });
    }
  }
  return problems;
}

/** Whether a mended copy only touched the numbers it was asked to: the others are all still in their field, and a new one is the original's. */
export function onlyMended(before: ReaderCopy, after: ReaderCopy, problems: FigureProblem[], original: OriginalFigures): boolean {
  return COPY_FIELDS.every(([field]) => {
    const added = figuresIn(after[field] ?? "");
    const removed = figuresIn(before[field] ?? "").filter((f) => {
      const at = added.findIndex((other) => other.digits === f.digits && other.unit === f.unit);
      if (at >= 0) added.splice(at, 1);
      return at < 0;
    });
    return removed.every((f) => problems.some((p) => p.field === field && p.digits === f.digits && p.unit === f.unit)) && added.every((f) => borneOut(f, original));
  });
}

/**
 * Public copy of the last day whose numbers still do not match the original after its one mend.
 * A correction of the copy made since takes an item off; one judged right (a number only its image shows) leaves with the day.
 */
export async function wrongFigures(now: number): Promise<FollowUp[]> {
  const at = new Date(now);
  const rows = await sql<{ id: string; title: string; problems: string[] }[]>`
    SELECT p.article_id AS id, p.title, n.output->'figureProblems' AS problems
    FROM publications p JOIN analyses n ON n.id = p.analysis_id
    WHERE n.created_at > ${new Date(now - 86_400_000)} AND n.created_at <= ${at} AND n.output ? 'figureProblems' AND ${listedCondition(at)}
      AND NOT EXISTS (SELECT 1 FROM editorial_overrides o WHERE o.article_id = p.article_id AND o.updated_at > n.created_at
        AND o.fields ?| ARRAY['title', 'summary', 'reason'])
    ORDER BY p.selected DESC, n.id`;
  if (!rows.length) return [];
  return [{
    key: "copy.figures",
    level: "later",
    agentOnly: true,
    agentType: "alert.digest",
    title: `${rows.length} 篇稿子的数字和原文对不上，重写一次后仍没改对`,
    detail: `${rows.map((r) => `${r.id}「${r.title}」：${r.problems.join("；")}`).join("\n   ")}\n   对照原文和配图，写错的在后台内容页更正；数字没错的不用改`,
  }];
}
