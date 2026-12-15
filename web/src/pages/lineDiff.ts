/** One line of a two-text diff: context (" "), removed ("-") or added ("+"). */
export interface LineDiffLine {
  op: " " | "+" | "-";
  line: string;
}

/** Cap on the LCS table size (oldLines × newLines) before falling back. */
const MAX_LCS_CELLS = 1_000_000;

/**
 * Simple line diff (LCS over lines) from `oldText` to `newText`:
 * " " lines are common, "-" lines exist only in the old text, "+" lines
 * only in the new text. Common prefix/suffix lines are trimmed first;
 * when the remaining middle is too large for the quadratic table, the
 * fallback is "remove the whole old middle, add the whole new middle"
 * (still a correct, if coarse, diff).
 */
export function diffLines(oldText: string, newText: string): LineDiffLine[] {
  if (oldText === newText) {
    return oldText.split("\n").map((line) => ({ op: " " as const, line }));
  }
  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  const out: LineDiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) out.push({ op: " ", line: oldLines[i] as string });
  out.push(...diffMiddle(oldMid, newMid));
  for (let i = 0; i < suffix; i += 1) {
    out.push({ op: " ", line: oldLines[oldLines.length - suffix + i] as string });
  }
  return out;
}

function diffMiddle(oldLines: string[], newLines: string[]): LineDiffLine[] {
  if (oldLines.length * newLines.length > MAX_LCS_CELLS) {
    return [
      ...oldLines.map((line) => ({ op: "-" as const, line })),
      ...newLines.map((line) => ({ op: "+" as const, line })),
    ];
  }
  const n = oldLines.length;
  const m = newLines.length;
  // lcs[i][j] = LCS length of oldLines[i..] and newLines[j..].
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        oldLines[i] === newLines[j]
          ? (lcs[i + 1]![j + 1] as number) + 1
          : Math.max(lcs[i + 1]![j] as number, lcs[i]![j + 1] as number);
    }
  }
  const out: LineDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      out.push({ op: " ", line: oldLines[i] as string });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]![j] as number) >= (lcs[i]![j + 1] as number)) {
      out.push({ op: "-", line: oldLines[i] as string });
      i += 1;
    } else {
      out.push({ op: "+", line: newLines[j] as string });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ op: "-", line: oldLines[i] as string });
    i += 1;
  }
  while (j < m) {
    out.push({ op: "+", line: newLines[j] as string });
    j += 1;
  }
  return out;
}
