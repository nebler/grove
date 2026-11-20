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
//! A push's commands and each section of a v0/v1 fetch end at a flush, or at a delim or a
//! response end (`0002`), which git's readers there take for a flush: they stop at any packet
//! that is not a line. In a v2 request a delim parts the head from the arguments, and git's
//! server refuses a response end anywhere.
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
//!
//! [`read_push`], [`read_v2`] and [`read_v1`] read a request's whole body, its pkt-lines then
//! what they ask, within one [`Bound`], and say what reading it counted; a binding makes one
//! call of a request. [`ref_name_str`] is where grove is stricter than git: a name that is not
//! UTF-8, which git takes, grove's store cannot key. And [`advertisement`] writes what grove's
//! server says it can do, beside the parsers that take what it says, so that the two cannot
//! drift apart: the capabilities are this module's constants.

use crate::object::ObjectId;
use crate::pktline::{self, Bound, Line, Lines, PktError, Until};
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
    /// A delim where git wants a line or a flush: among a v2 command's arguments.
    UnexpectedDelim { line: usize },
    /// A response end (`0002`) in a v2 request, which git's server takes nowhere (in the head it
    /// hits a `BUG`, among the arguments it wants the flush).
    ResponseEnd { line: usize },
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

// git's messages, without the line itself: those are the client's bytes. Two are the
// TypeScript's, whose texts a client may have seen: "protocol error: expected old/new/ref" and
// "unknown command".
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

/// Whether `line` is data, rather than a delim or a response end.
fn is_data(line: &Line<'_>) -> bool {
    match line {
        Line::Data(_) => true,
        Line::Delim | Line::ResponseEnd => false,
    }
}

/// Whether `lines` end a section as git's readers of a push and of a v0/v1 fetch end one: at a
/// flush, or at a delim or a response end, which they read as a flush (`packet_reader_read`
/// returns no line for any of the three).
fn ended(lines: &Lines<'_>) -> bool {
    lines.flushed || !lines.lines.iter().all(is_data)
}

/// The payload of `line`, the index `at` of a v2 request's lines: git's server refuses a delim
/// where it wants a line or a flush, and a response end anywhere.
fn v2_data<'a>(line: Line<'a>, at: usize) -> Result<&'a [u8], RequestError> {
    match line {
        Line::Data(data) => Ok(data),
        Line::Delim => Err(RequestError::UnexpectedDelim { line: at }),
        Line::ResponseEnd => Err(RequestError::ResponseEnd { line: at }),
    }
}

/// Whether a v0/v1 negotiation's line is `done`, after which git reads nothing.
fn is_done(line: &[u8]) -> bool {
    c_string(line) == b"done"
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
/// The commands end at the flush, or, as git's `read_head_info` reads them, at a delim or a
/// response end before it: the lines after one are not read.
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
/// [`RequestError::Unflushed`] if the lines end before a flush, a delim or a response end, and
/// [`RequestError::OutOfMemory`] if the commands cannot be held.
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
/// No lines at all, and no flush, is the end of the input, which git answers with nothing, as
/// it answers a flush alone: [`V2::End`].
///
/// The client names its object format with `object-format=<name>`, as often as it likes: git
/// refuses a name it does not know and one with no value as it reads the line, keeps the last
/// name it knows, and refuses it once the head is read if it is not SHA-1, so that
/// `object-format=sha256` followed by `object-format=sha1` is read.
///
/// # Errors
///
/// A [`RequestError`] where git's server refuses the request: a capability grove does not
/// advertise, another object format, no command, two, or one other than `ls-refs` and
/// `fetch`, an argument the command does not take, a want or a have without an id, lines that
/// do not end in a flush or have a second delim, a response end anywhere.
/// [`RequestError::OutOfMemory`] if the wants, the haves or the prefixes cannot be held.
pub fn v2<'a>(lines: &Lines<'a>) -> Result<V2<'a>, RequestError> {
    if !lines.flushed {
        return if lines.lines.is_empty() {
            Ok(V2::End)
        } else {
            Err(RequestError::Unflushed)
        };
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
    // The line of the last object format the client named, if it is SHA-256, which git knows and
    // does not serve here; `None` if it named SHA-1 last, or none.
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
            // What the client is: nothing to act on.
        } else if data == b"object-format" || data.starts_with(b"object-format=") {
            // git wants a value, and the name of an object format it knows.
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
        match c_string(v2_data(*data, line)?) {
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

/// How a v0/v1 client wants the pack: in side-band packets of at most `packet` bytes on band
/// 1, or raw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    SideBand { packet: usize },
    Raw,
}

/// How a v0/v1 fetch's negotiation ended, which says what git answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Negotiation {
    /// The client said `done`: git answers a NAK, then the pack.
    Done,
    /// The negotiation ended before `done`, at a flush, a delim or a response end: the client is
    /// still negotiating, and git answers a NAK alone.
    Pending,
    /// There was none: no wants, or nothing after them (the input ended, or its next packet is
    /// cut short). git answers nothing.
    Absent,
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
    pub negotiation: Negotiation,
}

/// Reads a protocol v0/v1 fetch: `wants`, the lines up to the first flush, and `negotiation`,
/// the lines after it, as git's `receive_needs` and `get_common_commits` read them. Each ends
/// at a flush, or at a delim or a response end before it, which git reads as a flush there;
/// the lines after it are not read. The capabilities borrow from the wants' lines (`'a`).
///
/// git takes a capability from any want, not only the first: `ofs-delta` and the framing are
/// read so. With no wants, git reads no further and sends nothing: then `negotiation` is not
/// read, and is [`Negotiation::Absent`], as it is when it holds no line and no flush (the input
/// ended after the wants). It ends at `done`, or before it, [`Negotiation::Pending`].
///
/// # Errors
///
/// [`RequestError::BadWant`] for a line of the wants that is not one (grove serves no shallow
/// clones, so `shallow` and `deepen` are not taken), [`RequestError::BadHave`] and
/// [`RequestError::ExpectedHaves`] for a negotiation line that is not a have or `done`,
/// [`RequestError::Unflushed`] for wants that end before their flush, or a negotiation with
/// lines that end before a flush or `done`, and [`RequestError::OutOfMemory`] if the wants
/// cannot be held.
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

    // git peeks for the negotiation allowing the input to end: with no wants, or none to peek
    // at, it answers nothing.
    if fetch.wants.is_empty() || (negotiation.lines.is_empty() && !negotiation.flushed) {
        return Ok(fetch);
    }

    fetch.negotiation = Negotiation::Pending;

    for (i, data) in negotiation.lines.iter().enumerate() {
        // The negotiation's lines are counted on from the wants'.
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

/// The ref `name` as text, or `None` if it is not UTF-8.
///
/// git takes a ref name of any bytes but those [`valid_ref_name`] refuses. grove's store keys
/// refs by string, so a caller that stores a ref refuses a name that is not UTF-8 rather than
/// decode it into another name (with replacement characters) and move that ref instead: here
/// grove is stricter than git. It borrows from `name`.
pub fn ref_name_str(name: &[u8]) -> Option<&str> {
    std::str::from_utf8(name).ok()
}

/// Why a request's body could not be read: its pkt-lines, or what they ask. Each is the error
/// it wraps, as it is: its code, cause, message, source, whose fault it is and whether it is a
/// limit are the wrapped error's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyError {
    Pkt(PktError),
    Request(RequestError),
}

impl BodyError {
    /// The wrapped error's code.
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

    fn is_limit(&self) -> bool {
        match self {
            Self::Pkt(error) => crate::CodedError::is_limit(error),
            Self::Request(error) => crate::CodedError::is_limit(error),
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::Pkt(error) => crate::CodedError::blame(error),
            Self::Request(error) => crate::CodedError::blame(error),
        }
    }
}

/// A request read from its body, borrowing from it (`'a`, through `T`): what it asks, where the
/// next byte after its lines is (a push's pack begins there), and what reading it counted
/// against the bound, each line one (a flush and a delim too) and its bytes, which a caller
/// charges as it would have charged its own reading.
#[derive(Debug, PartialEq, Eq)]
pub struct Body<T> {
    pub request: T,
    pub end: usize,
    pub spent: Bound,
}

/// A request's body refused: why, and what reading it had counted against its bound by then,
/// as [`Body::spent`] counts it, which a caller charges as it charges a body read, since the
/// work was done. A line refused for its length or for the bound is not counted; a line cut
/// short is, and a request refused for what it asks counts every line read, its flush too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused {
    pub error: BodyError,
    pub spent: Bound,
}

/// What reading `lines`, from `start`, counted against its bound: each line one, the flush too,
/// and their bytes, which are the bytes read (a flush and a delim take the 4 they count).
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

/// What is left of `bound` after `spent`, which a read within it counted.
fn less(bound: Bound, spent: Bound) -> Result<Bound, PktError> {
    let broken = PktError::Invariant("a read counted past its bound");

    Ok(Bound {
        lines: bound.lines.checked_sub(spent.lines).ok_or(broken)?,
        bytes: bound.bytes.checked_sub(spent.bytes).ok_or(broken)?,
    })
}

/// Two counts, one after the other.
fn sum(a: Bound, b: Bound) -> Result<Bound, PktError> {
    let broken = PktError::Invariant("a read counted past its bound");

    Ok(Bound {
        lines: a.lines.checked_add(b.lines).ok_or(broken)?,
        bytes: a.bytes.checked_add(b.bytes).ok_or(broken)?,
    })
}

/// The pkt-lines of `body` from `start` within `bound`, up to the packet `until` names, and what
/// reading them counted; a refusal with what was counted before it, as [`Refused`] says.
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
    // Nothing is counted for an invariant broken here: no input reaches it.
    let counted = spent(&lines, start).map_err(|error| Refused {
        error: BodyError::Pkt(error),
        spent: Bound { lines: 0, bytes: 0 },
    })?;

    Ok((lines, counted))
}

/// Whether `refused` is git's end of the input where it peeks at a packet allowing the input to
/// end, at `start` in `body`: a packet cut short there (a length of 3 or less is refused).
fn ends_input(refused: &Refused, body: &[u8], start: usize) -> bool {
    if let BodyError::Pkt(PktError::Truncated { at }) = refused.error {
        at == start && pktline::cut_short(body, start)
    } else {
        false
    }
}

/// Reads a push's body: its commands, as [`push_commands`] reads them, from the pkt-lines up to
/// the first flush, or a delim or a response end before it, within `bound`. The pack begins at
/// `end`. The commands borrow from `body`.
///
/// # Errors
///
/// [`Refused`], with [`BodyError::Pkt`] for lines that are not pkt-lines or go past `bound`, and
/// [`BodyError::Request`] with [`push_commands`]' errors.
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

/// Reads a protocol v2 request's body, as [`v2`] reads it, within `bound`. What it returns
/// borrows from `body`. A first packet cut short is, as no packet is, the end of the input, as
/// git's server peeks at it: [`V2::End`], counting what the cut packet's length said.
///
/// # Errors
///
/// [`Refused`], with [`BodyError::Pkt`] for lines that are not pkt-lines or go past `bound`, and
/// [`BodyError::Request`] with [`v2`]'s errors.
pub fn read_v2(body: &[u8], bound: Bound) -> Result<Body<V2<'_>>, Refused> {
    let (lines, spent) = match lines_of(body, 0, bound, Until::Flush) {
        Ok(read) => read,
        Err(refused) if ends_input(&refused, body, 0) => {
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

/// Reads a protocol v0/v1 fetch's body, as [`v1`] reads it: the wants up to the first flush,
/// then the negotiation up to the next or `done`, each ended as well by a delim or a response
/// end, both within one `bound`. As git does, it reads no negotiation after no wants, or after
/// wants without their end (which [`v1`] refuses), and nothing after `done`; and a first
/// negotiation packet cut short is no negotiation, as git peeks at it allowing the input to
/// end, counting what its length said. What it returns borrows from `body`.
///
/// # Errors
///
/// [`Refused`], with [`BodyError::Pkt`] for lines that are not pkt-lines or go past `bound`, and
/// [`BodyError::Request`] with [`v1`]'s errors; a refusal in the negotiation counts the wants'
/// lines too.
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
            // The input ends there: the next byte is past it, though the cut packet is counted
            // as its length said.
            Err(r) if ends_input(&r, body, wants.end) => (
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

/// The service a client asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Service {
    /// A fetch: `git-upload-pack`.
    UploadPack,
    /// A push: `git-receive-pack`.
    ReceivePack,
}

impl Service {
    /// The service's name, as a client names it: `git-upload-pack` or `git-receive-pack`.
    pub fn name(self) -> &'static str {
        match self {
            Self::UploadPack => "git-upload-pack",
            Self::ReceivePack => "git-receive-pack",
        }
    }
}

/// What grove's server says it is.
const AGENT: &[u8] = b"agent=grove/0.1";

/// What `git-upload-pack` advertises under protocol v2, one capability a line after
/// `version 2`: what it is, the two commands [`v2`] serves (`ls-refs` with the `unborn`
/// argument it takes), and the one object format it reads. [`v2`] takes no other capability;
/// what `fetch` takes beside wants and haves (`thin-pack`, `ofs-delta`, `include-tag`,
/// `no-progress`, `done`) every v2 server takes, unadvertised.
const UPLOAD_PACK_V2: [&[u8]; 4] = [AGENT, b"ls-refs=unborn", b"fetch", b"object-format=sha1"];

/// What `git-upload-pack` advertises under protocol v0/v1, on its first ref's line, before the
/// HEAD it points to and [`AGENT`]: the framings and the delta form [`v1`] reads, and that it
/// sends progress only when asked. No `thin-pack`, `shallow`, `deepen` or `multi_ack`: grove
/// sends the whole history the wants reach.
const UPLOAD_PACK_V1: [&[u8]; 3] = [b"side-band-64k", b"ofs-delta", b"no-progress"];

/// What `git-receive-pack` advertises, before [`AGENT`]: a report of each ref, deletions, and
/// the delta form the pack reader reads. No `atomic`, `push-options`, `push-cert`, `side-band`
/// or `quiet`: a client sends none unless it is advertised.
const RECEIVE_PACK: [&[u8]; 3] = [b"report-status", b"delete-refs", b"ofs-delta"];

/// A ref as the server advertises it: its name, the object it names, and for an annotated tag
/// the object its chain of tags ends at (`peeled`). The name borrows from the caller (`'a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdvertisedRef<'a> {
    pub name: &'a [u8],
    pub id: ObjectId,
    pub peeled: Option<ObjectId>,
}

/// What HEAD is: the full name of the ref it points to, and that ref's object if it exists. The
/// name borrows from the caller (`'a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Head<'a> {
    pub target: &'a [u8],
    pub id: Option<ObjectId>,
}

/// What grove's server answers `GET info/refs?service=<service>`: the service's name and a
/// flush, then under protocol v2 (`v2`, for `git-upload-pack` only: a push is v0 under any)
/// its capabilities a line each; otherwise every ref of `refs`, in their order, its
/// capabilities after the first, then a flush.
///
/// For a fetch, HEAD comes first if its target exists, and each tag with `peeled` is followed by
/// its peeled object, `<name>^{}`, as git's `upload-pack` lists them; a push lists neither. With
/// no ref to list, the capabilities go on git's placeholder line, the zero id and
/// `capabilities^{}`.
///
/// ```text
/// 001e# service=git-upload-pack
/// 0000
/// 00a3<id> HEAD\0side-band-64k ofs-delta no-progress symref=HEAD:refs/heads/main agent=grove/0.1
/// 003f<id> refs/heads/main
/// 0000
/// ```
///
/// # Errors
///
/// [`PktError::TooLong`] for a ref's line over what a pkt-line holds (a name of about 65,000
/// bytes; the store keeps names of at most [`MAX_REF_NAME`]), and [`PktError::OutOfMemory`] if
/// the advertisement cannot be held. It grows a line at a time.
pub fn advertisement(
    service: Service,
    refs: &[AdvertisedRef<'_>],
    head: Head<'_>,
    v2: bool,
) -> Result<Vec<u8>, PktError> {
    let mut out = Vec::new();

    pktline::push_line(&mut out, &[b"# service=", service.name().as_bytes()], &[])?;
    flush(&mut out)?;

    let fetch = match service {
        Service::UploadPack => true,
        Service::ReceivePack => false,
    };

    if v2 && fetch {
        pktline::push_line(&mut out, &[b"version 2"], &[])?;

        for capability in UPLOAD_PACK_V2 {
            pktline::push_line(&mut out, &[capability], &[])?;
        }

        flush(&mut out)?;

        return Ok(out);
    }

    let [a, b, c] = if fetch { UPLOAD_PACK_V1 } else { RECEIVE_PACK };
    let symref: &[&[u8]] = &[b"symref=HEAD:", head.target];
    let upload: [&[&[u8]]; 5] = [&[a], &[b], &[c], symref, &[AGENT]];
    let receive: [&[&[u8]]; 4] = [&[a], &[b], &[c], &[AGENT]];
    let capabilities: &[&[&[u8]]] = if fetch { &upload } else { &receive };
    // The capabilities go on the first line written, and then on none.
    let mut rest = capabilities;

    if fetch && let Some(id) = head.id {
        ref_line(&mut out, id, b"HEAD", b"", std::mem::take(&mut rest))?;
    }

    for r in refs {
        ref_line(&mut out, r.id, r.name, b"", std::mem::take(&mut rest))?;

        if fetch && let Some(peeled) = r.peeled {
            ref_line(&mut out, peeled, r.name, b"^{}", &[])?;
        }
    }

    if !rest.is_empty() {
        ref_line(&mut out, ObjectId::ZERO, b"capabilities^{}", b"", rest)?;
    }

    flush(&mut out)?;

    Ok(out)
}

/// Writes into `out` a ref's line of the advertisement: `<id> <name><suffix>`, then the
/// `capabilities` if there are any.
fn ref_line(
    out: &mut Vec<u8>,
    id: ObjectId,
    name: &[u8],
    suffix: &[u8],
    capabilities: &[&[&[u8]]],
) -> Result<(), PktError> {
    pktline::push_line(out, &[&id.hex(), b" ", name, suffix], capabilities)
}

/// Writes a flush into `out`, reserving its room first.
fn flush(out: &mut Vec<u8>) -> Result<(), PktError> {
    out.try_reserve(pktline::FLUSH.len())
        .map_err(|_| PktError::OutOfMemory)?;
    out.extend_from_slice(pktline::FLUSH);

    Ok(())
}
