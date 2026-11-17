// Whether git takes a URL as a submodule's: git v2.50.0's check_submodule_url, and the failures
// of url_normalize_1, which it refuses a URL that curl would get for.
// https://github.com/git/git/blob/v2.50.0/submodule-config.c
// https://github.com/git/git/blob/v2.50.0/urlmatch.c
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const HOST = /^[A-Za-z0-9._[:\]-]*/;

/** append_normalized_escapes succeeds: every `%` has two hex digits after it. */
const escapesOk = (s: string) => !/%(?![0-9a-fA-F]{2})/.test(s);

/** A path segment as normalized: unreserved characters' escapes (`%2e`) decoded, so `.` and `..` show. */
const segment = (s: string) => s.replace(/%2e/gi, ".");

/** The port of `rest` (what follows the host's `:`): empty, git's default for the scheme, or 1..65535. */
function portOk(scheme: string, rest: string): boolean {
  let port = rest.replace(/^0+/, "");

  if (port === "" && rest !== "") port = "0";

  if (port === "" || (scheme === "http" && port === "80") || (scheme === "https" && port === "443")) return true;

  return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

/** False where git's url_normalize returns NULL: a bad scheme, escape, host, port or a `..` above the root. */
function normalizes(url: string): boolean {
  const scheme = SCHEME.exec(url)?.[0];

  if (scheme === undefined) return false;

  let rest = url.slice(scheme.length);
  const slash = rest.search(/[/?#]/) < 0 ? rest.length : rest.search(/[/?#]/);
  const at = rest.indexOf("@");

  if (at >= 0 && at < slash) {
    if (!escapesOk(rest.slice(0, at))) return false;

    rest = rest.slice(at + 1);
  }

  const end = rest.search(/[/?#]/) < 0 ? rest.length : rest.search(/[/?#]/);
  const hostPort = rest.slice(0, end);

  if (hostPort === "" || hostPort.startsWith(":")) return false;

  // The port's colon is the last one after any IPv6 literal's `]`.
  const colon = hostPort.lastIndexOf(":") > hostPort.lastIndexOf("]") ? hostPort.lastIndexOf(":") : -1;
  const host = colon < 0 ? hostPort : hostPort.slice(0, colon);

  if ((HOST.exec(host)?.[0].length ?? 0) < host.length) return false;

  if (colon >= 0 && !portOk(scheme.slice(0, -3).toLowerCase(), hostPort.slice(colon + 1))) return false;

  const tail = rest.slice(end);
  const pathEnd = tail.search(/[?#]/) < 0 ? tail.length : tail.search(/[?#]/);
  let depth = 0;

  for (const s of tail.slice(tail.startsWith("/") ? 1 : 0, pathEnd).split("/")) {
    if (!escapesOk(s)) return false;

    if (segment(s) === "..") {
      if (depth === 0) return false;

      depth--;
    } else if (segment(s) !== ".") {
      depth++;
    }
  }

  return escapesOk(tail.slice(pathEnd));
}

/** url_decode: %XX escapes (but %00) as their bytes. */
const urlDecode = (s: string) => s.replace(/%([0-9a-fA-F]{2})/g, (e, hex: string) => (hex === "00" ? e : String.fromCharCode(Number.parseInt(hex, 16))));

/** check_submodule_url: no option (`-…`), no newline, no `../` escaping to a host, and a URL curl would get normalizes. */
export function goodUrl(url: string): boolean {
  if (url.startsWith("-")) return false;

  if (/^\.\.?[/\\]/.test(url) || url.startsWith("git://")) {
    if (urlDecode(url).includes("\n")) return false;

    let rest = url;
    let up = 0;

    for (let m = /^\.(\.?)[/\\]/.exec(rest); m; m = /^\.(\.?)[/\\]/.exec(rest)) {
      if (m[1]) up++;

      rest = rest.slice(m[0].length);
    }

    return !(up > 0 && (rest.startsWith(":") || rest.startsWith("/")));
  }

  const curl = /^(?:https?|ftps?)::(.*)$/s.exec(url)?.[1] ?? (/^(?:https?|ftps?):\/\//.test(url) ? url : null);

  // A normalized URL keeps a newline as %0A, which url_decode turns back into one.
  return curl === null || (normalizes(curl) && !/\n|%0a/i.test(curl));
}
