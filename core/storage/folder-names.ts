// Readable folder names made from labels: "Rules you always follow" -> "rules-you-always-follow".
// Names are compared without case, so the same data folder also works on Windows.

const MAX_LENGTH = 60;

// Letters that Unicode does not split into a base letter plus a mark.
const SPECIAL_LETTERS: Record<string, string> = {
  "đ": "d", "ð": "d", "ł": "l", "ø": "o", "æ": "ae", "œ": "oe", "ß": "ss", "þ": "th", "ı": "i",
};

// Names Windows refuses for files and folders, whatever the ending.
const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** A folder name made from a label; `fallback` is used when nothing readable is left (e.g. "module"). */
export function folderNameFrom(label: string, fallback: string): string {
  let name = label.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  name = Array.from(name, (letter) => SPECIAL_LETTERS[letter] ?? letter).join("");
  name = name.replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, MAX_LENGTH).replace(/-+$/, "");
  if (name === "") return fallback;
  if (WINDOWS_RESERVED.has(name)) return `${name}-${fallback}`;
  return name;
}

/** The base name, or base-2, base-3, ... whichever is not taken. `taken` holds lower-case names. */
export function uniqueFolderName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base.toLowerCase())) return base;
  for (let number = 2; ; number++) {
    const name = `${base}-${number}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}
