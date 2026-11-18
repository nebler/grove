// Names a filesystem reads as `.git`, `.gitmodules` or `.gitattributes`: HFS+ ignores case and
// some code points; NTFS ignores case, trailing dots and spaces and a stream suffix (`:…`), and
// has 8.3 short names (`git~1`, `gi7eba~1`, `gi7e~123`). A port of git v2.50.0's checks, byte for
// byte, so a name git refuses is refused here too:
// https://github.com/git/git/blob/v2.50.0/utf8.c (is_hfs_dot_generic, next_hfs_char, pick_one_utf8_char)
// https://github.com/git/git/blob/v2.50.0/path.c (is_ntfs_dotgit, is_ntfs_dot_generic)

/** The byte at `i`, or 0 past the end, as git reads a NUL-terminated name. */
const at = (b: Buffer, i: number) => b[i] ?? 0;
const lower = (c: number) => (c >= 0x41 && c <= 0x5a ? c + 32 : c);
const code = (s: string, i: number) => s.charCodeAt(i);
const continuation = (c: number) => (c & 0xc0) === 0x80;

/** git's pick_one_utf8_char: the code point at `p` and where the next begins, or null for malformed UTF-8. */
function utf8At(b: Buffer, p: number): [number, number] | null {
  const [s0, s1, s2, s3] = [at(b, p), at(b, p + 1), at(b, p + 2), at(b, p + 3)];

  if (s0 < 0x80) return [s0, p + 1];

  if ((s0 & 0xe0) === 0xc0) {
    if (!continuation(s1) || (s0 & 0xfe) === 0xc0) return null;

    return [((s0 & 0x1f) << 6) | (s1 & 0x3f), p + 2];
  }

  if ((s0 & 0xf0) === 0xe0) {
    const overlong = s0 === 0xe0 && (s1 & 0xe0) === 0x80;
    const surrogate = s0 === 0xed && (s1 & 0xe0) === 0xa0;
    const nonCharacter = s0 === 0xef && s1 === 0xbf && (s2 & 0xfe) === 0xbe;

    if (!continuation(s1) || !continuation(s2) || overlong || surrogate || nonCharacter) return null;

    return [((s0 & 0x0f) << 12) | ((s1 & 0x3f) << 6) | (s2 & 0x3f), p + 3];
  }

  if ((s0 & 0xf8) === 0xf0) {
    const overlong = s0 === 0xf0 && (s1 & 0xf0) === 0x80;
    const tooLarge = (s0 === 0xf4 && s1 > 0x8f) || s0 > 0xf4;

    if (!continuation(s1) || !continuation(s2) || !continuation(s3) || overlong || tooLarge) return null;

    return [((s0 & 0x07) << 18) | ((s1 & 0x3f) << 12) | ((s2 & 0x3f) << 6) | (s3 & 0x3f), p + 4];
  }

  return null;
}

// Code points HFS+ ignores in names: zero-width joiners, direction marks, the BOM.
const HFS_IGNORED = new Set([0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfeff]);

/**
 * is_hfs_dot_generic: `.` and `needle`, case-insensitively and skipping ignored code points, then
 * the end. Malformed UTF-8 reads as the end, as in git, so `.git` and a broken byte is `.git`.
 */
function isHfsDot(name: Buffer, needle: string): boolean {
  let p = 0;

  const next = (): number => {
    for (;;) {
      const r = utf8At(name, p);

      if (r === null) return 0;

      p = r[1];

      if (!HFS_IGNORED.has(r[0])) return r[0];
    }
  };

  if (next() !== 0x2e) return false;

  for (let i = 0; i < needle.length; i++) {
    const c = next();

    if (c > 127 || lower(c) !== code(needle, i)) return false;
  }

  const c = next();

  return c === 0 || c === 0x2f;
}

/** From `i`: only spaces and periods up to the end or a stream suffix (`:`). */
function onlySpacesAndPeriods(b: Buffer, from: number, separators: number[]): boolean {
  for (let i = from; ; i++) {
    const c = at(b, i);

    if (c === 0 || separators.includes(c)) return true;

    if (c !== 0x20 && c !== 0x2e) return false;
  }
}

/** is_ntfs_dotgit at `s`: `.git` or `git~1`, then only spaces and periods up to the end, a separator or `:`. */
function isNtfsDotGit(b: Buffer, s: number): boolean {
  const word = at(b, s) === 0x2e ? "git" : "it~1";
  const from = at(b, s) === 0x2e || lower(at(b, s)) === 0x67 ? s + 1 : -1;

  if (from < 0) return false;

  for (let i = 0; i < word.length; i++) {
    const c = at(b, from + i);
    const want = code(word, i);

    if ((want === 0x7e || want === 0x31 ? c : lower(c)) !== want) return false;
  }

  return onlySpacesAndPeriods(b, from + word.length, [0x2f, 0x5c, 0x3a]);
}

/** strncasecmp of the bytes at `s` against `word`'s first `n` characters. */
function startsWithFolded(b: Buffer, s: number, word: string, n: number): boolean {
  for (let i = 0; i < n; i++) if (lower(at(b, s + i)) !== code(word, i)) return false;

  return true;
}

/**
 * is_ntfs_dot_generic at `s`: `.<name>`, the short name `<first 6 of name>~1`…`~4`, or the
 * fall-back short name: up to 6 characters of `hash` (git's prefix for the name), `~`, a digit
 * 1-9 and more digits, 8 characters in all. Each then only spaces and periods to the end or `:`.
 */
function isNtfsDot(b: Buffer, s: number, name: string, hash: string): boolean {
  if (at(b, s) === 0x2e && startsWithFolded(b, s + 1, name, name.length)) return onlySpacesAndPeriods(b, s + 1 + name.length, [0x3a]);

  const d = at(b, s + 7);

  if (startsWithFolded(b, s, name, 6) && at(b, s + 6) === 0x7e && d >= 0x31 && d <= 0x34) return onlySpacesAndPeriods(b, s + 8, [0x3a]);

  let sawTilde = false;
  let i = 0;

  for (; i < 8; i++) {
    const c = at(b, s + i);

    if (c === 0) return false;

    if (sawTilde) {
      if (c < 0x30 || c > 0x39) return false;
    } else if (c === 0x7e) {
      const digit = at(b, s + ++i);

      if (digit < 0x31 || digit > 0x39) return false;

      sawTilde = true;
    } else if (i >= 6 || c & 0x80 || lower(c) !== code(hash, i)) {
      return false;
    }
  }

  return onlySpacesAndPeriods(b, s + i, [0x3a]);
}

/** Where each part after a backslash starts: NTFS reads `a\b` as a path. */
const afterBackslashes = (b: Buffer) => [...b.entries()].flatMap(([i, c]) => (c === 0x5c ? [i + 1] : []));

/**
 * Whether no spelling above can match, found without walking the name. HFS+'s begin with `.`
 * or a code point it ignores (a byte from 0x80 up); NTFS's begin with `.`, `g` or `~` (the short
 * names `git~1`, `gi7eba~1`, `~1`), or follow a backslash. Most names are none of these.
 */
function plain(name: Buffer): boolean {
  const c = name[0] ?? 0x2e;

  return c !== 0x2e && c !== 0x7e && (c | 0x20) !== 0x67 && c < 0x80 && !name.includes(0x5c);
}

/** A name git reads as .git (fsck's hasDotgit). */
export const isDotGit = (name: Buffer) =>
  !plain(name) && (isHfsDot(name, "git") || [0, ...afterBackslashes(name)].some((s) => isNtfsDotGit(name, s)));

/** A name git reads as .gitmodules: it must be a file, and git checks what it says. */
export const isDotGitmodules = (name: Buffer) =>
  !plain(name) && (isHfsDot(name, "gitmodules") || [0, ...afterBackslashes(name)].some((s) => isNtfsDot(name, s, "gitmodules", "gi7eba")));

/** A name git reads as .gitattributes. */
export const isDotGitattributes = (name: Buffer) => !plain(name) && (isHfsDot(name, "gitattributes") || isNtfsDot(name, 0, "gitattributes", "gi7d29"));
