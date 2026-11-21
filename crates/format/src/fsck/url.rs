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

fn relative(url: &[u8]) -> bool {
    matches!(
        url,
        [b'.', b'/' | b'\\', ..] | [b'.', b'.', b'/' | b'\\', ..]
    )
}

fn decodes_to_newline(url: &[u8]) -> bool {
    let decoded_from = url.iter().position(|&c| c == b':').unwrap_or(0);

    url.contains(&b'\n') || newline_escape(url, decoded_from)
}

fn has_newline(part: &[u8]) -> bool {
    part.contains(&b'\n') || newline_escape(part, 0)
}

fn newline_escape(url: &[u8], from: usize) -> bool {
    url.get(from..)
        .unwrap_or_default()
        .windows(3)
        .any(|w| matches!(w, [b'%', b'0', b'a' | b'A']))
}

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

fn escapes_ok(part: &[u8]) -> bool {
    part.iter().enumerate().all(|(i, &c)| {
        c != b'%'
            || i.checked_add(1)
                .and_then(|after| part.get(after..))
                .and_then(|hex| hex.get(..2))
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DotSegment {
    Current,
    Parent,
}

fn dot_segment(mut segment: &[u8]) -> Option<DotSegment> {
    let mut count = 0u8;

    while !segment.is_empty() {
        segment = match segment {
            [b'.', rest @ ..] | [b'%', b'2', b'e' | b'E', rest @ ..] => rest,
            _ => return None,
        };
        count = count.checked_add(1)?;
    }

    match count {
        1 => Some(DotSegment::Current),
        2 => Some(DotSegment::Parent),
        _ => None,
    }
}

fn port_ok(scheme: &[u8], port: &[u8]) -> bool {
    let significant = port.iter().position(|&c| c != b'0');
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

    let number = digits.iter().try_fold(0u32, |n, &d| {
        n.checked_mul(10)?.checked_add(char::from(d).to_digit(10)?)
    });

    digits.len() <= 5 && number.is_some_and(|n| (1..=65535).contains(&n))
}

fn normalizes_without_newline(url: &[u8]) -> bool {
    let Some((scheme, rest)) = scheme_and_rest(url) else {
        return false;
    };
    let Some(rest) = without_user(rest) else {
        return false;
    };
    let (host_port, tail) = rest.split_at(rest.iter().position(is_delimiter).unwrap_or(rest.len()));

    if !host_and_port_ok(scheme, host_port) {
        return false;
    }

    let (path, query) = tail.split_at(
        tail.iter()
            .position(|&c| c == b'?' || c == b'#')
            .unwrap_or(tail.len()),
    );

    path_ok(path) && escapes_ok(query) && !has_newline(query)
}

fn is_delimiter(c: &u8) -> bool {
    b"/?#".contains(c)
}

fn scheme_and_rest(url: &[u8]) -> Option<(&[u8], &[u8])> {
    let scheme_len = url
        .iter()
        .take_while(|&&c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))
        .count();
    let (scheme, after_scheme) = url.split_at(scheme_len);
    let rest = after_scheme.strip_prefix(b"://")?;

    scheme
        .first()
        .is_some_and(u8::is_ascii_alphabetic)
        .then_some((scheme, rest))
}

fn without_user(rest: &[u8]) -> Option<&[u8]> {
    let slash = rest.iter().position(is_delimiter).unwrap_or(rest.len());

    match rest.iter().position(|&c| c == b'@') {
        Some(at) if at < slash => {
            let (user, from_at) = rest.split_at(at);

            if !escapes_ok(user) || has_newline(user) {
                return None;
            }

            Some(from_at.get(1..).unwrap_or_default())
        }
        Some(_) | None => Some(rest),
    }
}

fn host_and_port_ok(scheme: &[u8], host_port: &[u8]) -> bool {
    let no_host = host_port.first().is_none_or(|&c| c == b':');

    if no_host && !scheme.eq_ignore_ascii_case(b"file") {
        return false;
    }

    let colon = host_port.iter().rposition(|&c| c == b':');
    let bracket = host_port.iter().rposition(|&c| c == b']');
    let (host, port) = match colon {
        Some(colon) if bracket.is_none_or(|bracket| colon > bracket) => {
            let (host, from_colon) = host_port.split_at(colon);

            (host, from_colon.get(1..))
        }
        Some(_) | None => (host_port, None),
    };

    host.iter()
        .all(|&c| c.is_ascii_alphanumeric() || b"._[:]-".contains(&c))
        && !port.is_some_and(|port| !port_ok(scheme, port) || (no_host && !port.is_empty()))
}

fn path_ok(path: &[u8]) -> bool {
    let mut depth = 0usize;
    let mut lowest_level_with_a_newline: Option<usize> = None;

    for segment in path
        .strip_prefix(b"/")
        .unwrap_or(path)
        .split(|&c| c == b'/')
    {
        if !escapes_ok(segment) {
            return false;
        }

        match dot_segment(segment) {
            Some(DotSegment::Current) => {}
            Some(DotSegment::Parent) => match depth.checked_sub(1) {
                Some(up) => {
                    depth = up;
                    lowest_level_with_a_newline =
                        lowest_level_with_a_newline.filter(|&at| at < depth);
                }
                None => return false,
            },
            None => {
                if lowest_level_with_a_newline.is_none() && has_newline(segment) {
                    lowest_level_with_a_newline = Some(depth);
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

    lowest_level_with_a_newline.is_none()
}
