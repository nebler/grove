//! What a client asks for: a push's ref commands, a fetch's wants and haves under protocol v2
//! and v0/v1, and the ref names those name. Each reads the pkt-lines [`crate::pktline::read`]
//! produced, and calls nothing back. A port of the parsing in grove's TypeScript
//! (`packages/store/src/git-http.ts` and `refs.ts`), decided by what git v2.50.0's server does
//! with the same bytes: `builtin/receive-pack.c` (`read_head_info`, `queue_command`),
//! `serve.c` (`process_request`), `ls-refs.c` (`ls_refs`), `upload-pack.c` (`process_args`,
//! `receive_needs`, `get_common_commits`) and `refs.c` (`check_refname_format`).
//!
//! A push is commands, then a flush, then the pack; a push from a shallow clone first names
//! the commits its history is cut at:
//!
//! ```text
//! shallow <id>
//! <old id> <new id> <ref name>\0<capabilities>
//! <old id> <new id> <ref name>
//! 0000
//! ```
//!
//! A fetch under protocol v2 is a command and capabilities, a delim, then the command's
//! arguments and a flush:
//!
//! ```text
//! command=fetch               command=ls-refs
//! agent=git/2.50.1            0001
//! 0001                        peel
//! want <id>                   symrefs
//! have <id>                   ref-prefix refs/heads/
//! done                        0000
//! 0000
//! ```
//!
//! Under v0/v1 it is wants (the first with the client's capabilities after its id), a flush,
//! then haves and `done`.
//!
//! git reads each line with one trailing newline taken off, and nothing else: a line with a
//! space at its end is another line. grove's TypeScript trims every line, Unicode spaces
//! included; this reads them as git does. git also reads an id's hex digits in either case,
//! and reads only the 40 digits of a want or a have, ignoring what follows; so does this.
//! And git holds a line as a C string, so what follows a NUL in a fetch's line, or a second
//! NUL in a push's first command, is not read; nor is it here.
//!
//! Where else the TypeScript differs, this follows git too: it reads a push's `shallow` lines,
//! which the TypeScript refuses, and does not let a push make a ref of one part under `refs/`
//! (`refs/foo`), which the TypeScript allows.
//!
//! Everything a parse returns borrows from the lines (`'a`), but for the ids, which are
//! parsed out, and the lists of them, which the caller owns.

use crate::object::ObjectId;
use crate::pktline::{Line, Lines};
use std::fmt;

/// The longest ref name grove takes, in bytes. git keeps a ref as a file, so its name is at most
/// Linux's PATH_MAX. This also bounds the lookups that check where a new ref may go.
pub const MAX_REF_NAME: usize = 4096;

/// From this many `ref-prefix` arguments on, git ignores them and lists every ref
/// (`ls-refs.c`'s `TOO_MANY_PREFIXES`).
const TOO_MANY_PREFIXES: usize = 65536;

/// git's `LARGE_PACKET_MAX`: side-band-64k's packets.
const SIDE_BAND_64K: usize = 65520;

/// git's `DEFAULT_PACKET_MAX`: side-band's packets.
const SIDE_BAND: usize = 1000;

/// Why a request could not be read. `line` is the index of the line with the problem among
/// the lines handed in. [`v1`] is handed two lists, the wants and the negotiation, and counts
/// the negotiation's lines on from the wants': with two wants, the negotiation's first line is
/// line 2.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestError {
    /// The lines end without the flush git waits for.
    Unflushed,
    /// A delim where git wants a line or a flush.
    UnexpectedDelim { line: usize },
    /// A push's command is not `<old id> <new id> <name>`.
    BadCommand { line: usize },
    /// A push's `shallow` line does not hold an id.
    BadShallow { line: usize },
    /// A push's capabilities, or a fetch's, name an object format other than SHA-1.
    ObjectFormat { line: usize },
    /// A v2 request's line before its arguments is neither a command nor a capability grove
    /// advertises (`agent`, `object-format`).
    UnknownCapability { line: usize },
    /// A v2 request asks for a command other than `ls-refs` and `fetch`.
    UnknownCommand { line: usize },
    /// A v2 request asks for a second command.
    TwoCommands { line: usize },
    /// A v2 request has capabilities but no command.
    NoCommand,
    /// An argument the command does not take.
    UnexpectedLine { line: usize },
    /// A `want` without an id.
    BadWant { line: usize },
    /// A `have` without an id.
    BadHave { line: usize },
    /// A v0/v1 negotiation line that is neither a `have` nor `done`.
    ExpectedHaves { line: usize },
    /// No memory could be had for the commands, the wants, the haves or the ref prefixes.
    OutOfMemory,
}

impl RequestError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged. It never changes once given, whatever the message says.
    pub fn code(&self) -> &'static str {
        match *self {
            Self::Unflushed => "request.unflushed",
            Self::UnexpectedDelim { .. } => "request.unexpected_delim",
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

// git's messages, without the line itself: those are the client's bytes. Two are the
// TypeScript's, whose texts a client may have seen: "protocol error: expected old/new/ref" and
// "unknown command".
impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match *self {
            Self::Unflushed => "the request ends before its flush",
            Self::UnexpectedDelim { line } => return write!(f, "expected flush at line {line}"),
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

// None of these wraps another error, and none is a limit the caller set.
impl crate::CodedError for RequestError {
    fn code(&self) -> &'static str {
        RequestError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Unflushed
            | Self::UnexpectedDelim { .. }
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

/// A line as git reads it: one trailing newline taken off.
fn chomp(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

/// `bytes` up to their first NUL, where a C string ends. It borrows from `bytes`.
fn until_nul(bytes: &[u8]) -> &[u8] {
    bytes.split(|&c| c == 0).next().unwrap_or_default()
}

/// A fetch's line as git compares it: the newline taken off, then, since git holds the line
/// as a C string, only what comes before its first NUL.
fn c_string(line: &[u8]) -> &[u8] {
    until_nul(chomp(line))
}

/// The id in the first 40 bytes of `hex`, of either case, as git's `get_oid_hex` reads it,
/// and what follows it; both borrow from `hex`.
fn id_prefix(hex: &[u8]) -> Option<(ObjectId, &[u8])> {
    let (digits, rest) = hex.split_at_checked(40)?;

    Some((ObjectId::from_any_hex(digits)?, rest))
}

/// `id`, or `None` for git's zero id, "no object".
fn present(id: ObjectId) -> Option<ObjectId> {
    (id != ObjectId::ZERO).then_some(id)
}

/// git's `isspace`, which is ASCII's but for the vertical tab and the form feed.
fn is_space(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r')
}

/// The value of `feature` in the capability list `list`, as git's `parse_feature_value` finds
/// it: the word at the start or after a space, then the end, a space or `=` and a value.
/// `Some(b"")` for a feature with no value. It borrows from `list`.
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

/// Whether the capabilities `list` name an object format other than SHA-1, which git refuses.
fn other_object_format(list: &[u8]) -> bool {
    feature(list, b"object-format").is_some_and(|format| format != b"sha1")
}

/// One command of a push: move `name` from `old` to `new`, where `None` is "no ref" (git's
/// zero id). The name and the capabilities borrow from the line (`'a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Command<'a> {
    pub old: Option<ObjectId>,
    pub new: Option<ObjectId>,
    /// Whatever bytes follow the second id and its space, up to a NUL: git takes any name here
    /// and refuses a bad one later, for that ref alone (see [`valid_ref_name`]).
    pub name: &'a [u8],
    /// What follows the NUL, empty if there is none: the client's capabilities, which it sends
    /// on its first command.
    pub capabilities: &'a [u8],
}

/// Reads a push's commands, as git's `read_head_info` does, from the lines before the pack.
/// The commands borrow from the lines (`'a`); the list of them is the caller's.
///
/// A push from a shallow clone sends a `shallow <id>` line for each commit its history is cut
/// at, whatever the server advertises, and git takes them anywhere among the commands. These
/// are read and checked as git does (an id after `shallow `, anything after the id ignored), and
/// are not commands: whether the pack and the objects already held reach every commit a new id
/// needs is for the store's check of what the push connects. git also takes a signed push's
/// certificate here; grove does not advertise one, and reads it as a bad command, as the
/// TypeScript does.
///
/// # Errors
///
/// [`RequestError::BadCommand`] for a line that is neither a command nor a `shallow` line,
/// [`RequestError::BadShallow`] for a `shallow` line without an id,
/// [`RequestError::ObjectFormat`] for capabilities naming another object format,
/// [`RequestError::UnexpectedDelim`] for a delim, [`RequestError::Unflushed`] if the lines do
/// not end in a flush, and [`RequestError::OutOfMemory`] if the commands cannot be held.
pub fn push_commands<'a>(lines: &Lines<'a>) -> Result<Vec<Command<'a>>, RequestError> {
    if !lines.flushed {
        return Err(RequestError::Unflushed);
    }

    let mut commands = Vec::new();

    commands
        .try_reserve_exact(lines.lines.len())
        .map_err(|_| RequestError::OutOfMemory)?;

    for (line, data) in lines.lines.iter().enumerate() {
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
        };
        let data = chomp(data);

        // git reads a line as a shallow one only if something follows `shallow `.
        if let Some(hex) = data.strip_prefix(b"shallow ")
            && !hex.is_empty()
        {
            id_prefix(hex).ok_or(RequestError::BadShallow { line })?;
            continue;
        }

        let mut parts = data.splitn(2, |&c| c == 0);
        let command = parts.next().unwrap_or_default();
        // git reads the capabilities as a C string too: a second NUL ends them.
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

/// A protocol v2 request, as git's `process_request` reads it. It borrows from the lines (`'a`).
#[derive(Debug, PartialEq, Eq)]
pub enum V2<'a> {
    LsRefs(LsRefs<'a>),
    Fetch(Fetch),
    /// A flush alone: the client is done, and nothing is answered.
    End,
}

/// What an `ls-refs` asks for. The prefixes borrow from the lines (`'a`).
#[derive(Debug, PartialEq, Eq)]
pub struct LsRefs<'a> {
    pub peel: bool,
    pub symrefs: bool,
    pub unborn: bool,
    pub prefixes: Prefixes<'a>,
}

/// What a `fetch` asks for. The ids are parsed out of the lines; the lists are the caller's.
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

/// Which refs an `ls-refs` lists: those whose names start with one of its `ref-prefix`
/// arguments, or every ref if it gave none, or 65,536 or more (as git does). The prefixes
/// borrow from the lines (`'a`); the list of them is the caller's.
///
/// Only the prefixes no other prefix starts are kept, sorted. Then the only one that can start
/// a name is the greatest one not after it, since any string that sorts between a prefix and a
/// name it starts also starts with that prefix: so a name is matched in O(log n).
#[derive(Debug, PartialEq, Eq)]
pub struct Prefixes<'a> {
    /// Empty for every ref.
    kept: Vec<&'a [u8]>,
}

impl Prefixes<'_> {
    /// Whether the ref `name` is to be listed.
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

/// Reads a protocol v2 request: its command and capabilities up to a delim, then the
/// command's arguments up to the flush. What it returns borrows from the lines (`'a`).
///
/// # Errors
///
/// A [`RequestError`] where git's server refuses the request: a capability grove does not
/// advertise, another object format, no command, two, or one other than `ls-refs` and
/// `fetch`, an argument the command does not take, a want or a have without an id, lines that
/// do not end in a flush or have a second delim. [`RequestError::OutOfMemory`] if the wants,
/// the haves or the prefixes cannot be held.
pub fn v2<'a>(lines: &Lines<'a>) -> Result<V2<'a>, RequestError> {
    if !lines.flushed {
        return Err(RequestError::Unflushed);
    }

    let all = lines.lines.as_slice();
    // The command and capabilities, and the index of the first argument: the arguments keep
    // their index among all the lines, for the errors that name one.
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

    for (line, data) in head.iter().enumerate() {
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
        };
        let data = c_string(data);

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
            // What the client is: nothing to act on.
        } else if data == b"object-format" || data.starts_with(b"object-format=") {
            // git wants a value, and its own.
            if data != b"object-format=sha1" {
                return Err(RequestError::ObjectFormat { line });
            }
        } else {
            return Err(RequestError::UnknownCapability { line });
        }
    }

    match command.ok_or(RequestError::NoCommand)? {
        Requested::LsRefs => ls_refs(all, first_arg).map(V2::LsRefs),
        Requested::Fetch => fetch(all, first_arg).map(V2::Fetch),
    }
}

/// The commands grove serves under protocol v2.
#[derive(Clone, Copy)]
enum Requested {
    LsRefs,
    Fetch,
}

/// git's `ls_refs`: `peel`, `symrefs`, `unborn` and `ref-prefix <prefix>`, and nothing else.
/// The arguments are the request's lines `all` from `first` on; the prefixes kept borrow from
/// the lines (`'a`).
fn ls_refs<'a>(all: &[Line<'a>], first: usize) -> Result<LsRefs<'a>, RequestError> {
    let mut ls = LsRefs {
        peel: false,
        symrefs: false,
        unborn: false,
        prefixes: Prefixes { kept: Vec::new() },
    };

    for (line, data) in all.iter().enumerate().skip(first) {
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
        };

        match c_string(data) {
            b"peel" => ls.peel = true,
            b"symrefs" => ls.symrefs = true,
            b"unborn" => ls.unborn = true,
            arg => {
                let prefix = arg
                    .strip_prefix(b"ref-prefix ")
                    .ok_or(RequestError::UnexpectedLine { line })?;

                // git keeps at most TOO_MANY_PREFIXES, and then uses none.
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

    // Unstable: a stable sort allocates its scratch space, infallibly. Equal prefixes are the
    // same bytes, so which comes first does not matter.
    kept.sort_unstable();
    kept.dedup_by(|later, earlier| later.starts_with(earlier));

    Ok(ls)
}

/// Adds `id` to `ids`.
fn push_id(ids: &mut Vec<ObjectId>, id: ObjectId) -> Result<(), RequestError> {
    ids.try_reserve(1).map_err(|_| RequestError::OutOfMemory)?;
    ids.push(id);

    Ok(())
}

/// git's `process_args`, for what grove's `fetch` advertises: wants, haves, `done`,
/// `thin-pack`, `ofs-delta`, `include-tag` and `no-progress`, which `git fetch -q` sends. The
/// arguments are the request's lines `all` from `first` on.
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
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
        };
        let arg = c_string(data);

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

/// How a v0/v1 client wants the pack: in side-band packets of at most `packet` bytes on band
/// 1, or raw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    SideBand { packet: usize },
    Raw,
}

/// A protocol v0/v1 fetch. The capabilities borrow from the lines (`'a`); the wants are the
/// caller's.
#[derive(Debug, PartialEq, Eq)]
pub struct V1<'a> {
    pub wants: Vec<ObjectId>,
    /// What follows the first want's id, as git reads it: the client's capabilities, a list
    /// separated by spaces (with one before the first).
    pub capabilities: &'a [u8],
    pub ofs_delta: bool,
    pub framing: Framing,
    /// Whether the client said `done`; if not, it is still negotiating, and is answered with a
    /// NAK.
    pub done: bool,
}

/// Reads a protocol v0/v1 fetch: `wants`, the lines up to the first flush, and `negotiation`,
/// the lines after it, as git's `receive_needs` and `get_common_commits` read them. The
/// capabilities borrow from the wants' lines (`'a`).
///
/// git takes a capability from any want, not only the first: `ofs-delta` and the framing are
/// read so. With no wants, git reads no further and sends nothing: then `negotiation` is not
/// read, and `done` is false.
///
/// # Errors
///
/// [`RequestError::BadWant`] for a line of the wants that is not one (grove serves no shallow
/// clones, so `shallow` and `deepen` are not taken), [`RequestError::BadHave`] and
/// [`RequestError::ExpectedHaves`] for a negotiation line that is not a have or `done`,
/// [`RequestError::UnexpectedDelim`] for a delim, [`RequestError::Unflushed`] for wants
/// without their flush or a negotiation that ends before a flush or `done`, and
/// [`RequestError::OutOfMemory`] if the wants cannot be held.
pub fn v1<'a>(wants: &Lines<'a>, negotiation: &Lines<'_>) -> Result<V1<'a>, RequestError> {
    if !wants.flushed {
        return Err(RequestError::Unflushed);
    }

    let mut fetch = V1 {
        wants: Vec::new(),
        capabilities: b"",
        ofs_delta: false,
        framing: Framing::Raw,
        done: false,
    };

    for (line, data) in wants.lines.iter().enumerate() {
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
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

    if fetch.wants.is_empty() {
        return Ok(fetch);
    }

    for (i, data) in negotiation.lines.iter().enumerate() {
        // The negotiation's lines are counted on from the wants'.
        #[expect(
            clippy::arithmetic_side_effects,
            reason = "both lists of lines are in memory, so their lengths sum to less than usize::MAX"
        )]
        let line = wants.lines.len() + i;
        let Line::Data(data) = *data else {
            return Err(RequestError::UnexpectedDelim { line });
        };

        let arg = c_string(data);

        if arg == b"done" {
            fetch.done = true;

            return Ok(fetch);
        }

        // git checks a have's id, and with no negotiation to do, grove keeps none.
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

/// Whether a push may name the ref `name` in a command that deletes it (`deleting`: its new id
/// is git's zero id) or in any other, as git's receive-pack decides (`update()` in
/// `builtin/receive-pack.c`), and it is at most [`MAX_REF_NAME`] bytes.
///
/// The name is under `refs/`, and what follows `refs/` is a name `git check-ref-format` takes:
/// no part between slashes is empty, starts with `.` or ends with `.lock`; there is no `..`, no
/// `@{`, no byte below 0x21 or 0x7f, none of `~ ^ : ? * [ \`; it does not end in `.` and is not
/// `@`. Bytes from 0x80 up are allowed, as git allows them. And it has two parts or more
/// (`refs/heads/main`, not `refs/main` or `refs/HEAD`), unless the command deletes the ref: git
/// checks the name of a ref to delete with `REFNAME_ALLOW_ONELEVEL`.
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
