//! Whether git takes a URL as a submodule's: git v2.50.0's `check_submodule_url`
//! (`submodule-config.c`), and the failures of `url_normalize_1` (`urlmatch.c`), for which
//! git refuses a URL it would hand to curl.
//!
//! git refuses a URL that starts with `-` (an option to whatever runs it); a relative URL or a
//! `git://` URL that decodes to one with a newline, or whose `../` climb out to a host or a
//! scheme; and an `http`, `https`, `ftp` or `ftps` URL that does not normalize (a bad scheme,
//! escape, host or port, a missing host where the scheme is not `file`, or a `..` above the
//! root) or whose normalized form decodes to one with a newline. Normalizing drops a path
//! segment a `..` removes, and a newline with it: `https://h/a%0a/../x` is taken.
//!
//! Everything here reads the bytes in place: nothing is decoded or normalized into a copy.

/// Whether git's fsck takes `url`, a submodule's `url` value.
pub(super) fn good_url(url: &[u8]) -> bool {
    if url.first() == Some(&b'-') {
        return false;
    }

    if relative(url) || url.starts_with(b"git://") {
        if decodes_to_newline(url) {
            return false;
        }

        let (climbs, rest) = leading_dots(url);

        return !(climbs && matches!(rest.first(), Some(b':' | b'/')));
    }

    curl_url(url).is_none_or(normalizes_without_newline)
}

/// Whether `url` starts with `./` or `../`, either slash: git checks relative URLs alike on
/// every platform.
fn relative(url: &[u8]) -> bool {
    matches!(
        url,
        [b'.', b'/' | b'\\', ..] | [b'.', b'.', b'/' | b'\\', ..]
    )
}

/// Whether `url_decode` makes a newline of `url`: a newline byte, or a `%0a` escape. The
/// decoder copies what is before the first colon as it is, so an escape there stays an escape.
fn decodes_to_newline(url: &[u8]) -> bool {
    let decoded_from = url.iter().position(|&c| c == b':').unwrap_or(0);

    url.contains(&b'\n') || newline_escape(url, decoded_from)
}

/// Whether a part of a URL to normalize holds a newline once normalized and decoded: a newline
/// byte, which normalizing escapes as `%0A`, or a `%0a` escape, which it keeps.
fn has_newline(part: &[u8]) -> bool {
    part.contains(&b'\n') || newline_escape(part, 0)
}

/// Whether `url` has a `%0a` escape, of either case, starting at `from` or later.
fn newline_escape(url: &[u8], from: usize) -> bool {
    url.get(from..)
        .unwrap_or_default()
        .windows(3)
        .any(|w| matches!(w, [b'%', b'0', b'a' | b'A']))
}

/// git's `count_leading_dotdots`: whether `url` climbs (has a `../` among its leading `./` and
/// `../`), and what follows them. The rest borrows from `url`.
fn leading_dots(mut url: &[u8]) -> (bool, &[u8]) {
    let mut climbs = false;

    loop {
        match url {
            [b'.', b'.', b'/' | b'\\', rest @ ..] => {
                climbs = true;
                url = rest;
            }
            [b'.', b'/' | b'\\', rest @ ..] => url = rest,
            _ => return (climbs, url),
        }
    }
}

/// git's `url_to_curl_url`: the URL git would hand to curl, if it would. It borrows from `url`.
fn curl_url(url: &[u8]) -> Option<&[u8]> {
    for transport in [&b"http::"[..], b"https::", b"ftp::", b"ftps::"] {
        if let Some(rest) = url.strip_prefix(transport) {
            return Some(rest);
        }
    }

    [&b"http://"[..], b"https://", b"ftp://", b"ftps://"]
        .iter()
        .any(|scheme| url.starts_with(scheme))
        .then_some(url)
}

/// Whether every `%` in `part` has two hex digits after it, as `append_normalized_escapes`
/// requires.
fn escapes_ok(part: &[u8]) -> bool {
    part.iter().enumerate().all(|(i, &c)| {
        c != b'%'
            || i.checked_add(1)
                .and_then(|after| part.get(after..))
                .and_then(|hex| hex.get(..2))
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    })
}

/// A path segment as normalization reads it: `Some(1)` for `.` and `Some(2)` for `..`, each
/// dot written as itself or escaped (`%2e`), which normalizing decodes; `None` for anything else.
fn dots(mut segment: &[u8]) -> Option<u8> {
    let mut count = 0u8;

    while !segment.is_empty() {
        segment = match segment {
            [b'.', rest @ ..] | [b'%', b'2', b'e' | b'E', rest @ ..] => rest,
            _ => return None,
        };
        count = count.checked_add(1).filter(|&n| n <= 2)?;
    }

    Some(count)
}

/// The port after a host's colon is as git takes it: empty, the scheme's own (80 for http, 443
/// for https), or a number from 1 to 65,535, leading zeros aside.
fn port_ok(scheme: &[u8], port: &[u8]) -> bool {
    let significant = port.iter().position(|&c| c != b'0');
    // All zeros is a port of 0; no digits at all is the scheme's own.
    let digits = match significant {
        Some(start) => port.get(start..).unwrap_or_default(),
        None if port.is_empty() => return true,
        None => b"0",
    };

    if (scheme.eq_ignore_ascii_case(b"http") && digits == b"80")
        || (scheme.eq_ignore_ascii_case(b"https") && digits == b"443")
    {
        return true;
    }

    // Five digits at most, so the number fits; a byte that is no digit is no port.
    let number = digits.iter().try_fold(0u32, |n, &d| {
        n.checked_mul(10)?.checked_add(char::from(d).to_digit(10)?)
    });

    digits.len() <= 5 && number.is_some_and(|n| (1..=65535).contains(&n))
}

/// Whether git's `url_normalize` takes `url` and what it makes decodes to no newline: a scheme
/// and `://`, escapes that are two hex digits in the user and the path, a host of the
/// characters git allows (or none, for `file`, which then has no port), a port it takes, no
/// `..` that climbs above the root, and no newline in the user, a path segment the
/// normalization keeps, or the query.
fn normalizes_without_newline(url: &[u8]) -> bool {
    let scheme_len = url
        .iter()
        .take_while(|&&c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))
        .count();
    let (scheme, after_scheme) = url.split_at(scheme_len);
    let Some(rest) = after_scheme.strip_prefix(b"://") else {
        return false;
    };

    if !scheme.first().is_some_and(u8::is_ascii_alphabetic) {
        return false;
    }

    let delimiter = |c: &u8| b"/?#".contains(c);
    let slash = rest.iter().position(delimiter).unwrap_or(rest.len());
    // The user and password, if any, end at the first `@` before the path.
    let rest = match rest.iter().position(|&c| c == b'@') {
        Some(at) if at < slash => {
            let (user, from_at) = rest.split_at(at);

            if !escapes_ok(user) || has_newline(user) {
                return false;
            }

            from_at.get(1..).unwrap_or_default()
        }
        Some(_) | None => rest,
    };
    let (host_port, tail) = rest.split_at(rest.iter().position(delimiter).unwrap_or(rest.len()));
    // git reads the host as missing if a colon or the path starts it. Only `file` may lack one.
    let no_host = host_port.first().is_none_or(|&c| c == b':');

    if no_host && !scheme.eq_ignore_ascii_case(b"file") {
        return false;
    }

    // The port's colon is the last one after any IPv6 literal's `]`.
    let colon = host_port.iter().rposition(|&c| c == b':');
    let bracket = host_port.iter().rposition(|&c| c == b']');
    let (host, port) = match colon {
        Some(colon) if bracket.is_none_or(|bracket| colon > bracket) => {
            let (host, from_colon) = host_port.split_at(colon);

            (host, from_colon.get(1..))
        }
        Some(_) | None => (host_port, None),
    };

    if !host
        .iter()
        .all(|&c| c.is_ascii_alphanumeric() || b"._[:]-".contains(&c))
    {
        return false;
    }

    // A `file` URL without a host may have an empty port and no other.
    if port.is_some_and(|port| !port_ok(scheme, port) || (no_host && !port.is_empty())) {
        return false;
    }

    let (path, query) = tail.split_at(
        tail.iter()
            .position(|&c| c == b'?' || c == b'#')
            .unwrap_or(tail.len()),
    );
    // Only whether the path is at its root, and whether a segment it keeps holds a newline,
    // matter: so a level is counted, not kept, and of the segments with a newline only the
    // lowest level one is at. A `..` that goes back to that level or above removes it and every
    // segment with a newline after it.
    let mut depth = 0usize;
    let mut newline_at: Option<usize> = None;

    for segment in path
        .strip_prefix(b"/")
        .unwrap_or(path)
        .split(|&c| c == b'/')
    {
        if !escapes_ok(segment) {
            return false;
        }

        match dots(segment) {
            Some(1) => {}
            Some(2) => match depth.checked_sub(1) {
                Some(up) => {
                    depth = up;
                    newline_at = newline_at.filter(|&at| at < depth);
                }
                None => return false,
            },
            Some(_) | None => {
                if newline_at.is_none() && has_newline(segment) {
                    newline_at = Some(depth);
                }

                #[expect(
                    clippy::arithmetic_side_effects,
                    reason = "one level a segment, and a URL has fewer segments than bytes"
                )]
                let down = depth + 1;

                depth = down;
            }
        }
    }

    escapes_ok(query) && newline_at.is_none() && !has_newline(query)
}
