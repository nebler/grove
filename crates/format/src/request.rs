use crate::object::ObjectId;
use crate::pktline::{self, Bound, Line, Lines, PktError, Until};
use std::fmt;

pub const MAX_REF_NAME: usize = 4096;

const TOO_MANY_PREFIXES: usize = 65536;

const SIDE_BAND_64K: usize = 65520;

const SIDE_BAND: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestError {
    Unflushed,
    UnexpectedDelim { line: usize },
    ResponseEnd { line: usize },
    BadCommand { line: usize },
    BadShallow { line: usize },
    ObjectFormat { line: usize },
    UnknownCapability { line: usize },
    UnknownCommand { line: usize },
    TwoCommands { line: usize },
    NoCommand,
    UnexpectedLine { line: usize },
    BadWant { line: usize },
    BadHave { line: usize },
    ExpectedHaves { line: usize },
    OutOfMemory,
}

impl RequestError {
    pub fn code(&self) -> &'static str {
        match *self {
            Self::Unflushed => "request.unflushed",
            Self::UnexpectedDelim { .. } => "request.unexpected_delim",
            Self::ResponseEnd { .. } => "request.response_end",
            Self::BadCommand { .. } => "request.bad_command",
            Self::BadShallow { .. } => "request.bad_shallow",
            Self::ObjectFormat { .. } => "request.object_format",
            Self::UnknownCapability { .. } => "request.unknown_capability",
            Self::UnknownCommand { .. } => "request.unknown_command",
            Self::TwoCommands { .. } => "request.two_commands",
            Self::NoCommand => "request.no_command",
            Self::UnexpectedLine { .. } => "request.unexpected_line",
            Self::BadWant { .. } => "request.bad_want",
            Self::BadHave { .. } => "request.bad_have",
            Self::ExpectedHaves { .. } => "request.expected_haves",
            Self::OutOfMemory => "request.out_of_memory",
        }
    }
}

impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match *self {
            Self::Unflushed => "the request ends before its flush",
            Self::UnexpectedDelim { line } => return write!(f, "expected flush at line {line}"),
            Self::ResponseEnd { line } => {
                return write!(f, "unexpected response end packet at line {line}");
            }
            Self::BadCommand { .. } => "protocol error: expected old/new/ref",
            Self::BadShallow { .. } => "protocol error: expected shallow sha",
            Self::ObjectFormat { .. } => "unsupported object format",
            Self::UnknownCapability { .. } => "unknown capability",
            Self::UnknownCommand { .. } => "unknown command",
            Self::TwoCommands { .. } => "a command requested after another",
            Self::NoCommand => "no command requested",
            Self::UnexpectedLine { .. } => "unexpected line",
            Self::BadWant { .. } => "protocol error, expected to get object ID",
            Self::BadHave { .. } => "expected SHA1 object",
            Self::ExpectedHaves { .. } => "expected SHA1 list",
            Self::OutOfMemory => "no memory for the request",
        };

        f.write_str(text)
    }
}

impl std::error::Error for RequestError {}

impl crate::CodedError for RequestError {
    fn code(&self) -> &'static str {
        RequestError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Unflushed
            | Self::UnexpectedDelim { .. }
            | Self::ResponseEnd { .. }
            | Self::BadCommand { .. }
            | Self::BadShallow { .. }
            | Self::ObjectFormat { .. }
            | Self::UnknownCapability { .. }
            | Self::UnknownCommand { .. }
            | Self::TwoCommands { .. }
            | Self::NoCommand
            | Self::UnexpectedLine { .. }
            | Self::BadWant { .. }
            | Self::BadHave { .. }
            | Self::ExpectedHaves { .. } => crate::Blame::Input,
            Self::OutOfMemory => crate::Blame::Host,
        }
    }
}

fn chomp(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

fn until_nul(bytes: &[u8]) -> &[u8] {
    bytes.split(|&c| c == 0).next().unwrap_or_default()
}

fn c_string(line: &[u8]) -> &[u8] {
    until_nul(chomp(line))
}

fn id_prefix(hex: &[u8]) -> Option<(ObjectId, &[u8])> {
    let (digits, rest) = hex.split_at_checked(ObjectId::HEX_LEN)?;

    Some((ObjectId::from_any_hex(digits)?, rest))
}

fn present(id: ObjectId) -> Option<ObjectId> {
    (id != ObjectId::ZERO).then_some(id)
}

fn is_space(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

fn feature<'a>(list: &'a [u8], feature: &[u8]) -> Option<&'a [u8]> {
    let mut from = 0;

    if feature.is_empty() {
        return None;
    }

    while let Some(rest) = list.get(from..) {
        let found = rest.windows(feature.len()).position(|w| w == feature)?;
        let at = from.checked_add(found)?;
        let after = at.checked_add(feature.len())?;
        let starts_word = at
            .checked_sub(1)
            .and_then(|before| list.get(before))
            .is_none_or(|&c| is_space(c));

        if starts_word {
            match list.get(after..)? {
                [] => return Some(b""),
                [c, ..] if is_space(*c) => return Some(b""),
                [b'=', value @ ..] => {
                    let end = value
                        .iter()
                        .position(|&c| matches!(c, b' ' | b'\t' | b'\n'));

                    return value.get(..end.unwrap_or(value.len()));
                }
                [_, ..] => {}
            }
        }

        from = at.checked_add(1)?;
    }

    None
}

fn other_object_format(list: &[u8]) -> bool {
    feature(list, b"object-format").is_some_and(|format| format != b"sha1")
}

fn is_data(line: &Line<'_>) -> bool {
    match line {
        Line::Data(_) => true,
        Line::Delim | Line::ResponseEnd => false,
    }
}

fn ended(lines: &Lines<'_>) -> bool {
    lines.flushed || !lines.lines.iter().all(is_data)
}

fn v2_data<'a>(line: Line<'a>, at: usize) -> Result<&'a [u8], RequestError> {
    match line {
        Line::Data(data) => Ok(data),
        Line::Delim => Err(RequestError::UnexpectedDelim { line: at }),
        Line::ResponseEnd => Err(RequestError::ResponseEnd { line: at }),
    }
}

fn is_done(line: &[u8]) -> bool {
    c_string(line) == b"done"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Command<'a> {
    pub old: Option<ObjectId>,
    pub new: Option<ObjectId>,
    pub name: &'a [u8],
    pub capabilities: &'a [u8],
}

pub fn push_commands<'a>(lines: &Lines<'a>) -> Result<Vec<Command<'a>>, RequestError> {
    if !ended(lines) {
        return Err(RequestError::Unflushed);
    }

    let mut commands = Vec::new();

    commands
        .try_reserve_exact(lines.lines.len())
        .map_err(|_| RequestError::OutOfMemory)?;

    for (line, data) in lines.lines.iter().enumerate() {
        let data = match *data {
            Line::Data(data) => chomp(data),
            Line::Delim | Line::ResponseEnd => break,
        };

        if let Some(hex) = data.strip_prefix(b"shallow ")
            && !hex.is_empty()
        {
            id_prefix(hex).ok_or(RequestError::BadShallow { line })?;
            continue;
        }

        let mut parts = data.splitn(2, |&c| c == 0);
        let command = parts.next().unwrap_or_default();
        let capabilities = until_nul(parts.next().unwrap_or_default());

        if other_object_format(capabilities) {
            return Err(RequestError::ObjectFormat { line });
        }

        let bad = RequestError::BadCommand { line };
        let (old, rest) = id_prefix(command).ok_or(bad)?;
        let (new, rest) = id_prefix(rest.strip_prefix(b" ").ok_or(bad)?).ok_or(bad)?;
        let name = rest.strip_prefix(b" ").ok_or(bad)?;

        commands.push(Command {
            old: present(old),
            new: present(new),
            name,
            capabilities,
        });
    }

    Ok(commands)
}

#[derive(Debug, PartialEq, Eq)]
pub enum V2<'a> {
    LsRefs(LsRefs<'a>),
    Fetch(Fetch),
    End,
}

#[derive(Debug, PartialEq, Eq)]
pub struct LsRefs<'a> {
    pub peel: bool,
    pub symrefs: bool,
    pub unborn: bool,
    pub prefixes: Prefixes<'a>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Fetch {
    pub wants: Vec<ObjectId>,
    pub haves: Vec<ObjectId>,
    pub done: bool,
    pub ofs_delta: bool,
    pub thin_pack: bool,
    pub include_tag: bool,
    pub no_progress: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Prefixes<'a> {
    kept: Vec<&'a [u8]>,
}

impl Prefixes<'_> {
    pub fn matches(&self, name: &[u8]) -> bool {
        if self.kept.is_empty() {
            return true;
        }

        let after = self.kept.partition_point(|&prefix| prefix <= name);

        after
            .checked_sub(1)
            .and_then(|i| self.kept.get(i))
            .is_some_and(|prefix| name.starts_with(prefix))
    }
}

pub fn v2<'a>(lines: &Lines<'a>) -> Result<V2<'a>, RequestError> {
    if !lines.flushed {
        return if lines.lines.is_empty() {
            Ok(V2::End)
        } else {
            Err(RequestError::Unflushed)
        };
    }

    let all = lines.lines.as_slice();
    let (head, first_arg) = match all.iter().position(|line| *line == Line::Delim) {
        #[expect(
            clippy::arithmetic_side_effects,
            reason = "at is the index of a line, so less than their number"
        )]
        Some(at) => (all.get(..at).unwrap_or_default(), at + 1),
        None if all.is_empty() => return Ok(V2::End),
        None => (all, all.len()),
    };
    let mut command = None;
    let mut sha256 = None;

    for (line, data) in head.iter().enumerate() {
        let data = c_string(v2_data(*data, line)?);

        if let Some(name) = data.strip_prefix(b"command=") {
            if command.is_some() {
                return Err(RequestError::TwoCommands { line });
            }

            command = Some(match name {
                b"ls-refs" => Requested::LsRefs,
                b"fetch" => Requested::Fetch,
                _ => return Err(RequestError::UnknownCommand { line }),
            });
        } else if data == b"agent" || data.starts_with(b"agent=") {
        } else if data == b"object-format" || data.starts_with(b"object-format=") {
            match data.strip_prefix(b"object-format=") {
                Some(b"sha1") => sha256 = None,
                Some(b"sha256") => sha256 = Some(line),
                Some(_) | None => return Err(RequestError::ObjectFormat { line }),
            }
        } else {
            return Err(RequestError::UnknownCapability { line });
        }
    }

    let command = command.ok_or(RequestError::NoCommand)?;

    if let Some(line) = sha256 {
        return Err(RequestError::ObjectFormat { line });
    }

    match command {
        Requested::LsRefs => ls_refs(all, first_arg).map(V2::LsRefs),
        Requested::Fetch => fetch(all, first_arg).map(V2::Fetch),
    }
}

#[derive(Clone, Copy)]
enum Requested {
    LsRefs,
    Fetch,
}

fn ls_refs<'a>(all: &[Line<'a>], first: usize) -> Result<LsRefs<'a>, RequestError> {
    let mut ls = LsRefs {
        peel: false,
        symrefs: false,
        unborn: false,
        prefixes: Prefixes { kept: Vec::new() },
    };

    for (line, data) in all.iter().enumerate().skip(first) {
        match c_string(v2_data(*data, line)?) {
            b"peel" => ls.peel = true,
            b"symrefs" => ls.symrefs = true,
            b"unborn" => ls.unborn = true,
            arg => {
                let prefix = arg
                    .strip_prefix(b"ref-prefix ")
                    .ok_or(RequestError::UnexpectedLine { line })?;

                if ls.prefixes.kept.len() < TOO_MANY_PREFIXES {
                    ls.prefixes
                        .kept
                        .try_reserve(1)
                        .map_err(|_| RequestError::OutOfMemory)?;
                    ls.prefixes.kept.push(prefix);
                }
            }
        }
    }

    let kept = &mut ls.prefixes.kept;

    if kept.len() >= TOO_MANY_PREFIXES {
        kept.clear();
    }

    kept.sort_unstable();
    kept.dedup_by(|later, earlier| later.starts_with(earlier));

    Ok(ls)
}

fn push_id(ids: &mut Vec<ObjectId>, id: ObjectId) -> Result<(), RequestError> {
    ids.try_reserve(1).map_err(|_| RequestError::OutOfMemory)?;
    ids.push(id);

    Ok(())
}

fn fetch(all: &[Line<'_>], first: usize) -> Result<Fetch, RequestError> {
    let mut fetch = Fetch {
        wants: Vec::new(),
        haves: Vec::new(),
        done: false,
        ofs_delta: false,
        thin_pack: false,
        include_tag: false,
        no_progress: false,
    };

    for (line, data) in all.iter().enumerate().skip(first) {
        let arg = c_string(v2_data(*data, line)?);

        if let Some(hex) = arg.strip_prefix(b"want ") {
            let (id, _) = id_prefix(hex).ok_or(RequestError::BadWant { line })?;

            push_id(&mut fetch.wants, id)?;
        } else if let Some(hex) = arg.strip_prefix(b"have ") {
            let (id, _) = id_prefix(hex).ok_or(RequestError::BadHave { line })?;

            push_id(&mut fetch.haves, id)?;
        } else {
            match arg {
                b"done" => fetch.done = true,
                b"ofs-delta" => fetch.ofs_delta = true,
                b"thin-pack" => fetch.thin_pack = true,
                b"include-tag" => fetch.include_tag = true,
                b"no-progress" => fetch.no_progress = true,
                _ => return Err(RequestError::UnexpectedLine { line }),
            }
        }
    }

    Ok(fetch)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    SideBand { packet: usize },
    Raw,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Negotiation {
    Done,
    Pending,
    Absent,
}

#[derive(Debug, PartialEq, Eq)]
pub struct V1<'a> {
    pub wants: Vec<ObjectId>,
    pub capabilities: &'a [u8],
    pub ofs_delta: bool,
    pub framing: Framing,
    pub negotiation: Negotiation,
}

pub fn v1<'a>(wants: &Lines<'a>, negotiation: &Lines<'_>) -> Result<V1<'a>, RequestError> {
    if !ended(wants) {
        return Err(RequestError::Unflushed);
    }

    let mut fetch = V1 {
        wants: Vec::new(),
        capabilities: b"",
        ofs_delta: false,
        framing: Framing::Raw,
        negotiation: Negotiation::Absent,
    };

    for (line, data) in wants.lines.iter().enumerate() {
        let data = match *data {
            Line::Data(data) => data,
            Line::Delim | Line::ResponseEnd => break,
        };
        let (id, features) = c_string(data)
            .strip_prefix(b"want ")
            .and_then(id_prefix)
            .ok_or(RequestError::BadWant { line })?;

        if fetch.wants.is_empty() {
            fetch.capabilities = features;
        }

        fetch.ofs_delta |= feature(features, b"ofs-delta").is_some();

        if feature(features, b"side-band-64k").is_some() {
            fetch.framing = Framing::SideBand {
                packet: SIDE_BAND_64K,
            };
        } else if feature(features, b"side-band").is_some() {
            fetch.framing = Framing::SideBand { packet: SIDE_BAND };
        }

        push_id(&mut fetch.wants, id)?;
    }

    if fetch.wants.is_empty() || (negotiation.lines.is_empty() && !negotiation.flushed) {
        return Ok(fetch);
    }

    fetch.negotiation = Negotiation::Pending;

    for (i, data) in negotiation.lines.iter().enumerate() {
        #[expect(
            clippy::arithmetic_side_effects,
            reason = "both lists of lines are in memory, so their lengths sum to less than usize::MAX"
        )]
        let line = wants.lines.len() + i;
        let arg = match *data {
            Line::Data(data) => c_string(data),
            Line::Delim | Line::ResponseEnd => return Ok(fetch),
        };

        if arg == b"done" {
            fetch.negotiation = Negotiation::Done;

            return Ok(fetch);
        }

        let hex = arg
            .strip_prefix(b"have ")
            .ok_or(RequestError::ExpectedHaves { line })?;

        id_prefix(hex).ok_or(RequestError::BadHave { line })?;
    }

    if negotiation.flushed {
        Ok(fetch)
    } else {
        Err(RequestError::Unflushed)
    }
}

pub fn valid_ref_name(name: &[u8], deleting: bool) -> bool {
    let forbidden = |c: &u8| *c <= b' ' || *c == 0x7f || b"~^:?*[\\".contains(c);
    let Some(rest) = name.strip_prefix(b"refs/") else {
        return false;
    };

    name.len() <= MAX_REF_NAME
        && rest != b"@"
        && (deleting || rest.contains(&b'/'))
        && !rest.ends_with(b".")
        && !rest.windows(2).any(|w| w == b".." || w == b"@{")
        && !rest.iter().any(forbidden)
        && rest
            .split(|&c| c == b'/')
            .all(|part| !part.is_empty() && !part.starts_with(b".") && !part.ends_with(b".lock"))
}

pub fn ref_name_str(name: &[u8]) -> Option<&str> {
    std::str::from_utf8(name).ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyError {
    Pkt(PktError),
    Request(RequestError),
}

impl BodyError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Pkt(error) => error.code(),
            Self::Request(error) => error.code(),
        }
    }
}

impl From<PktError> for BodyError {
    fn from(error: PktError) -> Self {
        Self::Pkt(error)
    }
}

impl From<RequestError> for BodyError {
    fn from(error: RequestError) -> Self {
        Self::Request(error)
    }
}

impl fmt::Display for BodyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Pkt(error) => error.fmt(f),
            Self::Request(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for BodyError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Pkt(error) => error.source(),
            Self::Request(error) => error.source(),
        }
    }
}

impl crate::CodedError for BodyError {
    fn code(&self) -> &'static str {
        BodyError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        match self {
            Self::Pkt(error) => crate::CodedError::cause_code(error),
            Self::Request(error) => crate::CodedError::cause_code(error),
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Pkt(error) => crate::CodedError::blame(error),
            Self::Request(error) => crate::CodedError::blame(error),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Body<T> {
    pub request: T,
    pub end: usize,
    pub spent: Bound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused {
    pub error: BodyError,
    pub spent: Bound,
}

fn spent(lines: &Lines<'_>, start: usize) -> Result<Bound, PktError> {
    let broken = PktError::Invariant("lines read past their count");

    Ok(Bound {
        lines: lines
            .lines
            .len()
            .checked_add(usize::from(lines.flushed))
            .ok_or(broken)?,
        bytes: lines.end.checked_sub(start).ok_or(broken)?,
    })
}

fn less(bound: Bound, spent: Bound) -> Result<Bound, PktError> {
    let broken = PktError::Invariant("a read counted past its bound");

    Ok(Bound {
        lines: bound.lines.checked_sub(spent.lines).ok_or(broken)?,
        bytes: bound.bytes.checked_sub(spent.bytes).ok_or(broken)?,
    })
}

fn sum(a: Bound, b: Bound) -> Result<Bound, PktError> {
    let broken = PktError::Invariant("a read counted past its bound");

    Ok(Bound {
        lines: a.lines.checked_add(b.lines).ok_or(broken)?,
        bytes: a.bytes.checked_add(b.bytes).ok_or(broken)?,
    })
}

fn lines_of(
    body: &[u8],
    start: usize,
    bound: Bound,
    until: Until,
) -> Result<(Lines<'_>, Bound), Refused> {
    let lines =
        pktline::read_until(body, start, bound, until).map_err(|(error, spent)| Refused {
            error: BodyError::Pkt(error),
            spent,
        })?;
    let counted = spent(&lines, start).map_err(|error| Refused {
        error: BodyError::Pkt(error),
        spent: Bound { lines: 0, bytes: 0 },
    })?;

    Ok((lines, counted))
}

fn a_first_packet_cut_short_ends_the_input(refused: &Refused, body: &[u8], start: usize) -> bool {
    if let BodyError::Pkt(PktError::Truncated { at }) = refused.error {
        at == start && pktline::cut_short(body, start)
    } else {
        false
    }
}

pub fn read_push(body: &[u8], bound: Bound) -> Result<Body<Vec<Command<'_>>>, Refused> {
    let (lines, spent) = lines_of(body, 0, bound, Until::Packet)?;

    Ok(Body {
        request: push_commands(&lines).map_err(|error| Refused {
            error: BodyError::Request(error),
            spent,
        })?,
        end: lines.end,
        spent,
    })
}

pub fn read_v2(body: &[u8], bound: Bound) -> Result<Body<V2<'_>>, Refused> {
    let (lines, spent) = match lines_of(body, 0, bound, Until::Flush) {
        Ok(read) => read,
        Err(refused) if a_first_packet_cut_short_ends_the_input(&refused, body, 0) => {
            return Ok(Body {
                request: V2::End,
                end: body.len(),
                spent: refused.spent,
            });
        }
        Err(refused) => return Err(refused),
    };

    Ok(Body {
        request: v2(&lines).map_err(|error| Refused {
            error: BodyError::Request(error),
            spent,
        })?,
        end: lines.end,
        spent,
    })
}

pub fn read_v1(body: &[u8], bound: Bound) -> Result<Body<V1<'_>>, Refused> {
    let (wants, first) = lines_of(body, 0, bound, Until::Packet)?;
    let broken = |error| Refused {
        error: BodyError::Pkt(error),
        spent: first,
    };
    let none = || Lines {
        lines: Vec::new(),
        end: wants.end,
        flushed: false,
    };
    let (negotiation, then) = if ended(&wants) && wants.lines.iter().any(is_data) {
        let left = less(bound, first).map_err(broken)?;

        match lines_of(body, wants.end, left, Until::PacketOr(is_done)) {
            Ok(read) => read,
            Err(r) if a_first_packet_cut_short_ends_the_input(&r, body, wants.end) => (
                Lines {
                    end: body.len(),
                    ..none()
                },
                r.spent,
            ),
            Err(r) => {
                return Err(Refused {
                    spent: sum(first, r.spent).map_err(broken)?,
                    ..r
                });
            }
        }
    } else {
        (none(), Bound { lines: 0, bytes: 0 })
    };
    let spent = sum(first, then).map_err(broken)?;

    Ok(Body {
        request: v1(&wants, &negotiation).map_err(|error| Refused {
            error: BodyError::Request(error),
            spent,
        })?,
        end: negotiation.end,
        spent,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Service {
    UploadPack,
    ReceivePack,
}

impl Service {
    pub fn name(self) -> &'static str {
        match self {
            Self::UploadPack => "git-upload-pack",
            Self::ReceivePack => "git-receive-pack",
        }
    }
}

const AGENT: &[u8] = b"agent=grove/0.1";

const UPLOAD_PACK_V2: [&[u8]; 4] = [AGENT, b"ls-refs=unborn", b"fetch", b"object-format=sha1"];

const UPLOAD_PACK_V1: [&[u8]; 3] = [b"side-band-64k", b"ofs-delta", b"no-progress"];

const RECEIVE_PACK: [&[u8]; 3] = [b"report-status", b"delete-refs", b"ofs-delta"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdvertisedRef<'a> {
    pub name: &'a [u8],
    pub id: ObjectId,
    pub peeled: Option<ObjectId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Head<'a> {
    pub target: &'a [u8],
    pub id: Option<ObjectId>,
}

pub fn advertisement(
    service: Service,
    refs: &[AdvertisedRef<'_>],
    head: Head<'_>,
    v2: bool,
) -> Result<Vec<u8>, PktError> {
    let mut measured = pktline::LineWriter { out: None, len: 0 };
    advertise_lines(&mut measured, service, refs, head, v2)?;

    let mut out = Vec::new();
    out.try_reserve_exact(measured.len)
        .map_err(|_| PktError::OutOfMemory)?;
    let mut writing = pktline::LineWriter {
        out: Some(&mut out),
        len: 0,
    };
    advertise_lines(&mut writing, service, refs, head, v2)?;

    Ok(out)
}

fn advertise_lines(
    out: &mut pktline::LineWriter<'_>,
    service: Service,
    refs: &[AdvertisedRef<'_>],
    head: Head<'_>,
    v2: bool,
) -> Result<(), PktError> {
    out.push_line(&[b"# service=", service.name().as_bytes()], &[])?;
    out.flush()?;

    let fetch = match service {
        Service::UploadPack => true,
        Service::ReceivePack => false,
    };

    if v2 && fetch {
        out.push_line(&[b"version 2"], &[])?;

        for capability in UPLOAD_PACK_V2 {
            out.push_line(&[capability], &[])?;
        }

        out.flush()?;

        return Ok(());
    }

    let [a, b, c] = if fetch { UPLOAD_PACK_V1 } else { RECEIVE_PACK };
    let symref: &[&[u8]] = &[b"symref=HEAD:", head.target];
    let upload: [&[&[u8]]; 5] = [&[a], &[b], &[c], symref, &[AGENT]];
    let receive: [&[&[u8]]; 4] = [&[a], &[b], &[c], &[AGENT]];
    let capabilities: &[&[&[u8]]] = if fetch { &upload } else { &receive };
    let mut rest = capabilities;

    if fetch && let Some(id) = head.id {
        ref_line(out, id, b"HEAD", b"", std::mem::take(&mut rest))?;
    }

    for r in refs {
        ref_line(out, r.id, r.name, b"", std::mem::take(&mut rest))?;

        if fetch && let Some(peeled) = r.peeled {
            ref_line(out, peeled, r.name, b"^{}", &[])?;
        }
    }

    if !rest.is_empty() {
        ref_line(out, ObjectId::ZERO, b"capabilities^{}", b"", rest)?;
    }

    out.flush()
}

fn ref_line(
    out: &mut pktline::LineWriter<'_>,
    id: ObjectId,
    name: &[u8],
    suffix: &[u8],
    capabilities: &[&[&[u8]]],
) -> Result<(), PktError> {
    out.push_line(&[&id.hex(), b" ", name, suffix], capabilities)
}
