// Cutting a range of lines out of a file's text, exactly as it stands.
// A line ends after "\n" (so a "\r\n" ending stays whole with its line); the last line may have no ending.
// A lone "\r" is not a line break. An empty text has no lines; "a\n" has one line, "a\nb" has two.
// Every line keeps its own ending, so lines 1 to the last put together give back the whole text.

/** Where each line starts in the text; the line runs up to the next start (or the end of the text). */
export function lineStarts(text: string): number[] {
  if (text === "") return [];
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1 && at + 1 < text.length; at = text.indexOf("\n", at + 1)) {
    starts.push(at + 1);
  }
  return starts;
}

/** The number of lines in the text, counted as lineStarts counts them. */
export function countLines(text: string): number {
  return lineStarts(text).length;
}

/**
 * Lines from..to (1-based, both included) of the text, each with its own line ending.
 * When the range runs past the last line, only the lines that exist are given: `to` is then the last line,
 * and when even `from` lies past it, `text` is "" and `to` is from - 1 (nothing delivered).
 */
export function cutLines(text: string, from: number, to: number): { text: string; from: number; to: number; lineCount: number } {
  const starts = lineStarts(text);
  const lineCount = starts.length;
  if (from > lineCount) return { text: "", from, to: from - 1, lineCount };
  const lastLine = Math.min(to, lineCount);
  const begin = starts[from - 1] ?? 0;
  const end = starts[lastLine] ?? text.length;
  return { text: text.slice(begin, end), from, to: lastLine, lineCount };
}
