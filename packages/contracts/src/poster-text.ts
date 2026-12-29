// The same line breaks for a measured canvas and a server poster. The caller supplies the
// measure in its own units. Stop reading at the excerpt boundary even for a very long article.
const words = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
const glyphs = words && new Intl.Segmenter("zh", { granularity: "grapheme" });

function* segments(text: string, segmenter: Intl.Segmenter | null) {
  if (segmenter) {
    for (const part of segmenter.segment(text)) yield part.segment;
  } else {
    // An older browser can still break between Chinese characters without splitting surrogate pairs.
    yield* text;
  }
}

const closing = /^[，。！？：；、）”’》】」』％,.!?:;%)\]]/;
const opening = /[（“‘《【「『(\[]$/;

/** Keep a word with its closing punctuation, numbers with their units and Latin names such as
 * GPT-5.2 intact. A space travels with the following word and disappears at a line break. */
function* tokens(text: string) {
  let last = "", space = "";
  for (const part of segments(text, words)) {
    if (/^\s+$/.test(part)) { space = " "; continue; }
    if (last && (closing.test(part) || opening.test(last)
        || (last.trimStart() === '"' || (part === '"' && !space))
        || (!space && /[\w+'\-./]$/.test(last) && /^[\w+'\-./]/.test(part))
        || (!space && (/^[\p{Mark}\u200d\u{1f3fb}-\u{1f3ff}]/u.test(part) || last.endsWith("\u200d")))
        || (/\d$/.test(last) && /^(?:年|月|日|个|章|条|万|亿|倍|%|GB|MB|TB)$/.test(part)))) {
      last += space + part;
    } else {
      if (last) yield last;
      last = space + part;
    }
    space = "";
  }
  if (last) yield last;
}

const joined = (row: string[]) => row.join("").trimStart();

export function posterLines(text: string, room: number, count: number, measure: (value: string) => number, balance = false): string[] {
  if (count < 1 || room <= 0 || !text) return [];
  const width = (row: string[]) => measure(joined(row));
  const rows: string[][] = [[]];
  for (const token of tokens(text)) {
    const parts = measure(token.trimStart()) > room ? segments(token, glyphs) : [token];
    for (const part of parts) {
      const row = rows.at(-1)!;
      if (width([...row, part]) <= room) row.push(part);
      else if (rows.length < count && row.length && measure(part.trimStart()) <= room) rows.push([part]);
      else {
        while (row.length > 1 && width([...row, "…"]) > room) row.pop();
        // A single wide word gives up graphemes for the ellipsis, never half an emoji.
        const kept = Array.from(segments(joined(row), glyphs));
        while (kept.length && measure(kept.join("") + "…") > room) kept.pop();
        rows[rows.length - 1] = [kept.join("").replace(/[，。；、：,;:.\s]+$/u, "") + (measure("…") <= room ? "…" : "")];
        return rows.map(joined).filter(Boolean);
      }
    }
  }

  // Balance headlines from the bottom up. Body copy keeps its measure except for a stranded last word.
  for (let pass = 1; pass < rows.length; pass++) {
    let changed = false;
    for (let i = rows.length - 1; i > 0; i--) {
      const a = rows[i - 1]!, b = rows[i]!;
      while (a.length > 1 && (balance || width(b) < room * 0.24)) {
        const next = [a.at(-1)!, ...b];
        if (width(next) > room || width(next) >= width(a) || closing.test(joined(next))) break;
        b.unshift(a.pop()!);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return rows.map(joined).filter(Boolean);
}
