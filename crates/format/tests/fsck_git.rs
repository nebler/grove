//! git as the judge of the object checks: each case below is written into a repository with
//! `git hash-object -w --literally`, a ref is pointed at it, and `git fsck --strict` (which
//! checks `.gitmodules` and `.gitattributes` too, as `receive.fsckObjects` does) gives git's
//! verdict, as `packages/store/test/fsck-oracle.ts` asks for it. The crate's verdict is
//! [`check`] of the object and, for a tree, [`check_special`] of each special file it names.
//! The two must agree, but for the cases named in [`STRICTER`], [`BY_PLATFORM`] and
//! [`NOT_ONE_OBJECT`].
//!
//! The cases are those of `fsck.test.ts`, `names.test.ts` and `numbers.test.ts`, and the
//! corners where the crate follows git and the TypeScript does not.

// Tests may unwrap, panic, index, add, cast, assert, print and copy: a failure is the test failing. clippy.toml
// allows the first three in test functions only, not in the helpers beside them.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::disallowed_macros,
    clippy::disallowed_methods
)]

mod common;

use common::{BASE_BLOB, Base, Git, git_accepts};
use grove_format::fsck::{check, check_special, special_files};
use grove_format::object::{ObjectId, ObjectType, hash};

/// Cases git accepts and the crate refuses on purpose, as the TypeScript does: modes git only
/// notes or reads past, uppercase hex, a date after extra space, a `.gitattributes` link, and a
/// `.gitmodules` git accepts on every platform but that holds a BOM or a NUL, or that git
/// would have to cut short.
const STRICTER: &[&str] = &[
    "mode 100645",
    "mode 1100644, which git keeps in 16 bits as 100644",
    "mode 140000",
    "an uppercase tree id",
    "an uppercase parent id",
    "a tag of an uppercase object id",
    "a date after two spaces",
    "a date after a tab",
    "a .gitattributes symlink",
    ".gitmodules: a BOM, then a good config",
    ".gitmodules: a NUL in a value",
    ".gitmodules: 1 MiB and a byte of spaces",
];

/// Cases the crate refuses whose verdict from git depends on whether the platform's `char` is
/// signed (x86, Apple's arm64) or not (Linux's arm64), with git's verdict on each (true: it
/// accepts): where `char` is signed, git reads a BOM as a line it cannot parse, and 0xff as the
/// end of the file, though it reads on past it (`special.rs`); where not, it skips a BOM and reads
/// 0xff as any byte. The crate refuses each, since one git does. Git here is held to the verdict
/// for this platform's `char`; the other was given by git 2.50.1 built with `-funsigned-char`.
const BY_PLATFORM: &[(&str, bool, bool)] = &[
    // (case, signed, unsigned)
    (".gitmodules: a BOM, then a bad name", true, false),
    (".gitmodules: 0xff, then a bad name", true, false),
    (
        ".gitmodules: 0xff in a quoted path that is an option",
        true,
        false,
    ),
    (
        ".gitmodules: 0xff after a url going above its root",
        false,
        true,
    ),
    (
        ".gitmodules: 0xff after a backslash, then a path that is an option",
        false,
        true,
    ),
    (".gitmodules: 0xff after a CR, then a bad name", false, true),
    (
        ".gitmodules: 0xff after a bare key, under a bad name",
        false,
        true,
    ),
    (
        ".gitmodules: 0xff after the spaces after a key, under a bad name",
        false,
        true,
    ),
    (
        ".gitmodules: 0xff after a backslash in a value, under a bad name",
        false,
        true,
    ),
];

/// Whether this platform's C `char`, which git reads a `.gitmodules` through, is signed.
const SIGNED_CHAR: bool = std::ffi::c_char::MIN != 0;

/// Cases git refuses for what the object names, not for the object: the store's walk checks
/// those, not [`check`].
const NOT_ONE_OBJECT: &[&str] = &[
    "a tree id that is a blob",
    "a tag whose type isn't its object's",
];

/// One object to judge, and the blobs it names that the base does not have.
struct Case {
    what: String,
    kind: ObjectType,
    data: Vec<u8>,
    blobs: Vec<Vec<u8>>,
}

fn case(what: &str, kind: ObjectType, data: Vec<u8>) -> Case {
    Case {
        what: what.to_owned(),
        kind,
        data,
        blobs: Vec::new(),
    }
}

/// A tree of `entries` (mode, name, id) as given, in that order: no sorting, no checks.
fn tree(entries: &[(&str, &[u8], ObjectId)]) -> Vec<u8> {
    entries
        .iter()
        .flat_map(|(mode, name, id)| [mode.as_bytes(), b" ", name, b"\0", &id.0].concat())
        .collect()
}

const WHO: &str = "t <t@t> 0 +0000";

/// A commit of `head` lines and then `body`.
fn commit(head: &str) -> Vec<u8> {
    format!("{head}\n\nm\n").into_bytes()
}

/// `fsck.test.ts`'s cases, and the corners named above.
fn object_cases(b: &Base) -> Vec<Case> {
    use ObjectType::{Commit, Tag, Tree};

    let (t, c, x) = (b.tree, b.commit, b.blob);
    let short: String = t.to_hex().chars().skip(1).collect();
    let upper = t.to_hex().to_uppercase();
    let one = |mode: &str, name: &[u8], id| tree(&[(mode, name, id)]);

    vec![
        case(
            "a commit",
            Commit,
            commit(&format!("tree {t}\nauthor {WHO}\ncommitter {WHO}")),
        ),
        case(
            "a merge with extra headers",
            Commit,
            commit(&format!(
                "tree {t}\nparent {c}\nparent {c}\nauthor {WHO}\ncommitter {WHO}\nencoding latin1\ngpgsig x\n y"
            )),
        ),
        case(
            "a commit that is only its header",
            Commit,
            format!("tree {t}\nauthor {WHO}\ncommitter {WHO}\n").into_bytes(),
        ),
        case(
            "two tree lines",
            Commit,
            commit(&format!(
                "tree {t}\ntree {t}\nauthor {WHO}\ncommitter {WHO}"
            )),
        ),
        case(
            "a parent before the tree",
            Commit,
            commit(&format!(
                "parent {c}\ntree {t}\nauthor {WHO}\ncommitter {WHO}"
            )),
        ),
        case(
            "a short tree id",
            Commit,
            commit(&format!("tree {short}\nauthor {WHO}\ncommitter {WHO}")),
        ),
        case(
            "no author",
            Commit,
            commit(&format!("tree {t}\ncommitter {WHO}")),
        ),
        case(
            "two authors",
            Commit,
            commit(&format!(
                "tree {t}\nauthor {WHO}\nauthor {WHO}\ncommitter {WHO}"
            )),
        ),
        case(
            "no committer",
            Commit,
            commit(&format!("tree {t}\nauthor {WHO}")),
        ),
        case(
            "a parent after the author",
            Commit,
            commit(&format!(
                "tree {t}\nauthor {WHO}\nparent {c}\ncommitter {WHO}"
            )),
        ),
        case(
            "an author without an email",
            Commit,
            commit(&format!("tree {t}\nauthor t 0 +0000\ncommitter {WHO}")),
        ),
        case(
            "an author without a space before the email",
            Commit,
            commit(&format!("tree {t}\nauthor t<t@t> 0 +0000\ncommitter {WHO}")),
        ),
        case(
            "a > in the author's name",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t> <t@t> 0 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a zero-padded date",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 01 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a short time zone",
            Commit,
            commit(&format!("tree {t}\nauthor t <t@t> 0 +00\ncommitter {WHO}")),
        ),
        case(
            "a date past 2^63",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 99999999999999999999 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a NUL in the message",
            Commit,
            format!("tree {t}\nauthor {WHO}\ncommitter {WHO}\n\nm\0m\n").into_bytes(),
        ),
        case(
            "an unterminated header",
            Commit,
            format!("tree {t}\nauthor {WHO}\ncommitter {WHO}").into_bytes(),
        ),
        case(
            "a tree id that is a blob",
            Commit,
            commit(&format!("tree {x}\nauthor {WHO}\ncommitter {WHO}")),
        ),
        case(
            "a tag",
            Tag,
            format!("object {c}\ntype commit\ntag v1\ntagger {WHO}\n\nt\n").into_bytes(),
        ),
        case(
            "a tag without a tagger",
            Tag,
            format!("object {c}\ntype commit\ntag v1\n\nt\n").into_bytes(),
        ),
        case(
            "a tag without a type",
            Tag,
            format!("object {c}\ntag v1\n\nt\n").into_bytes(),
        ),
        case(
            "a tag of type nonsense",
            Tag,
            format!("object {c}\ntype nonsense\ntag v1\n\nt\n").into_bytes(),
        ),
        case(
            "a tag without an object",
            Tag,
            b"type commit\ntag v1\n\nt\n".to_vec(),
        ),
        case(
            "a tag without a name",
            Tag,
            format!("object {c}\ntype commit\n\nt\n").into_bytes(),
        ),
        case(
            "a tag with a bad tagger",
            Tag,
            format!("object {c}\ntype commit\ntag v1\ntagger t 0 +0000\n\nt\n").into_bytes(),
        ),
        case(
            "a tag whose type isn't its object's",
            Tag,
            format!("object {c}\ntype tree\ntag v1\n\nt\n").into_bytes(),
        ),
        case(
            "a tree",
            Tree,
            tree(&[
                ("100644", b"a", x),
                ("100755", b"b", x),
                ("120000", b"c", x),
                ("40000", b"d", t),
                ("160000", b"e", c),
            ]),
        ),
        case("an empty tree", Tree, Vec::new()),
        case(
            "entries out of order",
            Tree,
            tree(&[("100644", b"b", x), ("100644", b"a", x)]),
        ),
        case(
            "a name twice",
            Tree,
            tree(&[("100644", b"a", x), ("100644", b"a", x)]),
        ),
        case(
            "a file and a directory of one name",
            Tree,
            tree(&[("100644", b"a", x), ("40000", b"a", t)]),
        ),
        case(
            "a name twice, apart",
            Tree,
            tree(&[
                ("100644", b"a", x),
                ("100644", b"a-b", x),
                ("40000", b"a", t),
            ]),
        ),
        case("mode 100664", Tree, one("100664", b"a", x)),
        case("a zero-padded mode", Tree, one("040000", b"a", t)),
        case("mode 100645", Tree, one("100645", b"a", x)),
        case("an entry named .", Tree, one("100644", b".", x)),
        case("an entry named ..", Tree, one("40000", b"..", t)),
        case("an entry named .git", Tree, one("40000", b".git", t)),
        case("an entry named .GIT", Tree, one("40000", b".GIT", t)),
        case(
            "an entry named .git. (NTFS)",
            Tree,
            one("40000", b".git.", t),
        ),
        case(
            "an entry named git~1 (NTFS)",
            Tree,
            one("40000", b"git~1", t),
        ),
        case(
            "an entry named .g\u{200c}it (HFS+)",
            Tree,
            one("40000", ".g\u{200c}it".as_bytes(), t),
        ),
        case("a name with a slash", Tree, one("100644", b"a/b", x)),
        case("an empty name", Tree, one("100644", b"", x)),
        case(
            "a .gitmodules symlink",
            Tree,
            one("120000", b".gitmodules", x),
        ),
        case(
            "a .gitmodules directory",
            Tree,
            one("40000", b".gitmodules", t),
        ),
        case("a null oid", Tree, one("100644", b"a", ObjectId::ZERO)),
        case("a name that isn't UTF-8", Tree, one("100644", b"\xff", x)),
        case(
            "a truncated entry",
            Tree,
            one("100644", b"a", x)[..20].to_vec(),
        ),
        // The corners the TypeScript, and so the crate, are stricter in.
        case(
            "mode 1100644, which git keeps in 16 bits as 100644",
            Tree,
            one("1100644", b"a", x),
        ),
        case("mode 140000", Tree, one("140000", b"a", x)),
        case(
            "an uppercase tree id",
            Commit,
            commit(&format!("tree {upper}\nauthor {WHO}\ncommitter {WHO}")),
        ),
        case(
            "an uppercase parent id",
            Commit,
            commit(&format!(
                "tree {t}\nparent {}\nauthor {WHO}\ncommitter {WHO}",
                c.to_hex().to_uppercase()
            )),
        ),
        case(
            "a tag of an uppercase object id",
            Tag,
            format!(
                "object {}\ntype commit\ntag v1\n\nt\n",
                c.to_hex().to_uppercase()
            )
            .into_bytes(),
        ),
        case(
            "a date after two spaces",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t>  5 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a date after a tab",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> \t5 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a .gitattributes symlink",
            Tree,
            one("120000", b".gitattributes", x),
        ),
        // numbers.test.ts: the dates at the edge of 2^63. git takes 2^63 - 1, which the
        // TypeScript refuses; the crate follows git.
        case(
            "a date of 2^63 - 1",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 9223372036854775807 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a date of 2^63",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 9223372036854775808 +0000\ncommitter {WHO}"
            )),
        ),
        // A reviewer's probe: idents, dates and tags at their edges.
        case(
            "an author with an empty name",
            Commit,
            commit(&format!("tree {t}\nauthor  <t@t> 0 +0000\ncommitter {WHO}")),
        ),
        case(
            "an author with an empty email",
            Commit,
            commit(&format!("tree {t}\nauthor t <> 0 +0000\ncommitter {WHO}")),
        ),
        case(
            "a time zone of -9999",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 0 -9999\ncommitter {WHO}"
            )),
        ),
        case(
            "a date of 2^64 - 1",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 18446744073709551615 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a date of 2^64",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> 18446744073709551616 +0000\ncommitter {WHO}"
            )),
        ),
        case(
            "a tag whose name is no ref name",
            Tag,
            format!("object {c}\ntype commit\ntag a..b\ntagger {WHO}\n\nt\n").into_bytes(),
        ),
        case(
            "a tag with a header after its tagger",
            Tag,
            format!("object {c}\ntype commit\ntag v1\ntagger {WHO}\nextra x\n\nt\n").into_bytes(),
        ),
        case(
            "a tag with two taggers",
            Tag,
            format!("object {c}\ntype commit\ntag v1\ntagger {WHO}\ntagger {WHO}\n\nt\n")
                .into_bytes(),
        ),
        case(
            "a tag with a line after its name that is no tagger",
            Tag,
            format!("object {c}\ntype commit\ntag v1\ntaggerx\n\nt\n").into_bytes(),
        ),
        case(
            "a date of a million digits",
            Commit,
            commit(&format!(
                "tree {t}\nauthor t <t@t> {} +0000\ncommitter {WHO}",
                "9".repeat(1_000_000)
            )),
        ),
    ]
}

/// `.gitmodules` spellings, as symlinks, which git refuses only for the real aliases.
const MODULES_NAMES: &[&str] = &[
    ".gitmodules",
    ".GITMODULES",
    ".gitmodules.",
    ".gitmodules . ",
    ".gitmodules::$DATA",
    ".gitmodules:x",
    "a\\.gitmodules",
    "gitmod~1",
    "GITMOD~4",
    "gitmod~5",
    "gi7eba~1",
    "gi7eba~9",
    "gi7eb~12",
    "gi7e~123",
    "gi~12345",
    "~1234567",
    "gi7e~123. .",
    "gi7eb~1x",
    "gi7e~0",
    "gitmod~1x",
    "gitmodules",
    ".gitmodulesx",
];

/// `.git` spellings, as directories, which git refuses only for the real aliases.
const GIT_NAMES: &[&[u8]] = &[
    b"GIT~1",
    b"git~1.",
    b"git~2",
    b".git::$INDEX_ALLOCATION",
    b".git:x",
    b".git . .",
    b"x\\.git",
    b"x\\git~1",
    b".gitx",
    b"a.git",
    "\u{feff}.git".as_bytes(),
    ".gi\u{200d}t".as_bytes(),
    ".g\u{206a}it".as_bytes(),
    b".git\xff",
    b".gi\xc0\xaf",
    ".git\u{200c}x".as_bytes(),
    b"git~10",
    b"a\\b\\git~1",
];

/// Spellings of `.gitmodules`, as files holding a bad name, which git checks only for the real
/// aliases.
const MODULES_FILES: &[&str] = &[
    "g~123456",
    "gi7eba~1234",
    ".gitmodules\\",
    "~1234567",
    "x\\~1234567",
];

/// `.gitattributes` spellings, as directories.
const ATTRIBUTES_NAMES: &[&str] = &[
    ".gitattributes",
    ".GitAttributes.",
    "gi7d29~1",
    "gitatt~2",
    "gi7d2~19",
    ".gitattributes::$DATA",
    "gitatt~5",
];

/// `.gitmodules` contents, `names.test.ts`'s and then those of the corners named above.
const MODULES: &[(&str, &[u8])] = &[
    ("a submodule", b"[submodule \"lib\"]\n\tpath = lib\n\turl = https://example.com/lib.git\n\tupdate = rebase\n"),
    ("a name with ..", b"[submodule \"../../hooks\"]\n\tpath = x\n\turl = https://example.com/x\n"),
    ("a name with a .. component", b"[submodule \"a/../b\"]\n\tpath = x\n"),
    ("a name with a .. component between backslashes", b"[submodule \"a\\\\..\\\\b\"]\n\tpath = x\n"),
    ("a name with .. inside a component", b"[submodule \"a..b\"]\n\tpath = x\n"),
    ("a name of escaped dots", b"[submodule \"\\.\\.\"]\n\tpath = x\n"),
    ("an empty name", b"[submodule \"\"]\n\tpath = x\n"),
    ("a name with .. on a key alone", b"[submodule \"..\"]\n\tactive\n"),
    ("a url that is an option", b"[submodule \"x\"]\n\turl = --upload-pack=touch /tmp/pwned\n"),
    ("a quoted url that is an option", b"[submodule \"x\"]\n\turl = \"-x\"\n"),
    ("a path that is an option", b"[submodule \"x\"]\n\tpath = -x\n"),
    ("an update command", b"[submodule \"x\"]\n\tupdate = !rm -rf /\n"),
    ("a relative url", b"[submodule \"x\"]\n\turl = ../lib.git\n"),
    ("a relative url escaping to a scheme", b"[submodule \"x\"]\n\turl = ../:evil\n"),
    ("a relative url escaping to a host", b"[submodule \"x\"]\n\turl = ./../..//x\n"),
    ("a relative url with an escaped newline", b"[submodule \"x\"]\n\turl = ../x%0aevil\n"),
    ("a git:// url with an escaped newline", b"[submodule \"x\"]\n\turl = git://example.com/x%0a\n"),
    ("a url with a space in the host", b"[submodule \"x\"]\n\turl = https://exa mple.com/x\n"),
    ("a url with a port over 65535", b"[submodule \"x\"]\n\turl = https://example.com:99999/x\n"),
    ("a url with port 0", b"[submodule \"x\"]\n\turl = https://example.com:0/x\n"),
    ("a url with https's own port", b"[submodule \"x\"]\n\turl = https://example.com:443/x\n"),
    ("a url with a bad escape", b"[submodule \"x\"]\n\turl = https://example.com/%zz\n"),
    ("a url with a bad escape in its user", b"[submodule \"x\"]\n\turl = https://u%zz@example.com/x\n"),
    ("a url going above its root", b"[submodule \"x\"]\n\turl = https://example.com/../x\n"),
    ("a url going above its root through escaped dots", b"[submodule \"x\"]\n\turl = https://example.com/a/%2e%2e/../x\n"),
    ("a url with .. that stays under its root", b"[submodule \"x\"]\n\turl = https://example.com/a/../x?q=%41#f\n"),
    ("an https url with an escaped newline", b"[submodule \"x\"]\n\turl = https://example.com/%0aevil\n"),
    ("an https url with a newline", b"[submodule \"x\"]\n\turl = \"https://example.com/\\nevil\"\n"),
    ("an http:: url without a scheme after it", b"[submodule \"x\"]\n\turl = http::example.com/x\n"),
    ("an IPv6 url", b"[submodule \"x\"]\n\turl = https://[::1]:8080/x\n"),
    ("an https url without a host", b"[submodule \"x\"]\n\turl = https:///x\n"),
    ("an ssh url (git leaves those to ssh's own check)", b"[submodule \"x\"]\n\turl = ssh://-oProxyCommand=x/y\n"),
    ("an option behind a comment", b"[submodule \"x\"]\n\turl = https://example.com/x ; --upload-pack\n"),
    ("an old-style section with a bad path", b"[submodule.Foo]\n\tpath = -x\n"),
    ("CRLF lines with a bad path", b"[submodule \"a\"]\r\n\tpath = -x\r\n"),
    ("a BOM, then a bad name", b"\xef\xbb\xbf[submodule \"..\"]\n\tpath = x\n"),
    ("a BOM, then a good config", b"\xef\xbb\xbf[submodule \"x\"]\n\tpath = x\n\turl = https://example.com/x\n"),
    ("no subsection", b"[submodule]\n\turl = -x\n"),
    ("a bad name after a line git can't parse", b"[submodule \"a\"]\n\tpath = \"unterminated\n[submodule \"..\"]\n\turl = x\n"),
    ("another section", b"[core]\n\teditor = -x\n"),
    // Where git and the TypeScript differ, and the crate follows git.
    ("a vertical tab before a path that is an option", b"[submodule \"x\"]\n\tpath =\x0b-x\n"),
    ("a form feed before a section header", b"\x0c[submodule \"..\"]\n\tpath = x\n"),
    ("an escaped newline before a relative url's colon", b"[submodule \"x\"]\n\turl = ../x%0a:evil\n"),
    ("0xff after a url going above its root", b"[submodule \"x\"]\n\turl = https://h/..\xff\n"),
    ("0xff after a backslash, then a path that is an option", b"[submodule \"x\"]\n\tpath = \\\xff-x\n"),
    ("0xff after a CR, then a bad name", b"[submodule \"x\"]\n\r\xff\n[submodule \"..\"]\n\tpath = y\n"),
    // Signed: 0xff ends a key's name, so the key is bare (or, after a backslash, a value goes on
    // past the end of the line), and the bad name is checked. Unsigned: a line git cannot parse.
    ("0xff after a bare key, under a bad name", b"[submodule \"..\"]\n\tpath\xff\n"),
    ("0xff after the spaces after a key, under a bad name", b"[submodule \"..\"]\n\tx \xff\n"),
    ("0xff after a backslash in a value, under a bad name", b"[submodule \"..\"]\n\tx = \\\xff\n"),
    // A reviewer's probe: schemes, relative urls, headers, line ends, ports and paths.
    ("an ftp url with an escaped newline", b"[submodule \"x\"]\n\turl = ftp://h/%0a\n"),
    ("an ftps url with port 0", b"[submodule \"x\"]\n\turl = ftps://h:0/x\n"),
    ("an https:: url without a scheme after it", b"[submodule \"x\"]\n\turl = https::h/x\n"),
    ("an uppercase scheme, which git hands to no curl", b"[submodule \"x\"]\n\turl = HTTPS://h/%0a\n"),
    ("a relative url of backslashes", b"[submodule \"x\"]\n\turl = .\\..\\:x\n"),
    ("a relative url of backslashes before a slash", b"[submodule \"x\"]\n\turl = ..\\..\\/x\n"),
    ("a section of submodule and a dot", b"[submodule.]\n\tpath = x\n"),
    ("a section header broken by a newline", b"[submodule\n\"..\"]\n\tpath = x\n"),
    ("CR-only lines with a bad url", b"[submodule \"a\"]\r\turl = -x\r"),
    ("a partial BOM, then a bad name", b"\xef\xbb[submodule \"..\"]\n\tpath = x\n"),
    ("a url with an empty port", b"[submodule \"x\"]\n\turl = https://h:/x\n"),
    ("a url with port 000", b"[submodule \"x\"]\n\turl = https://h:000/x\n"),
    ("a url with port 0443", b"[submodule \"x\"]\n\turl = https://h:0443/x\n"),
    ("an https url with port 080", b"[submodule \"x\"]\n\turl = https://h:080/x\n"),
    ("a url with port 065535", b"[submodule \"x\"]\n\turl = https://h:065535/x\n"),
    ("a url with a user and no host", b"[submodule \"x\"]\n\turl = https://u@/x\n"),
    ("an IPv6 url with bytes after its bracket", b"[submodule \"x\"]\n\turl = https://[::1]x/x\n"),
    ("a url going above its root after a .", b"[submodule \"x\"]\n\turl = https://h/./..\n"),
    ("a url whose .. removes an empty segment", b"[submodule \"x\"]\n\turl = https://h//..\n"),
    ("a url going above its root through a half-escaped ..", b"[submodule \"x\"]\n\turl = https://h/.%2E/..\n"),
    ("a url with .. in its query", b"[submodule \"x\"]\n\turl = https://h?/..\n"),
    ("a url with an escaped slash before ..", b"[submodule \"x\"]\n\turl = https://h/%2f..\n"),
    ("an http:: url of a file:// url without a host", b"[submodule \"x\"]\n\turl = http::file:///x\n"),
    ("an http:: url of file:// alone", b"[submodule \"x\"]\n\turl = http::file://\n"),
    ("an https:: url of a FILE:// url with a user and no host", b"[submodule \"x\"]\n\turl = https::FILE://u@/x\n"),
    ("an http:: url of a file:// url with an empty port and no host", b"[submodule \"x\"]\n\turl = http::file://:/x\n"),
    ("an http:: url of a file:// url with a port and no host", b"[submodule \"x\"]\n\turl = http::file://:80/x\n"),
    ("an http:: url of a file:// url whose host starts with a colon", b"[submodule \"x\"]\n\turl = http::file://:a:/x\n"),
    ("an http:: url of a file:// url with a host and a port", b"[submodule \"x\"]\n\turl = http::file://h:80/x\n"),
    ("an https url without a host but a port", b"[submodule \"x\"]\n\turl = https://:80/x\n"),
    ("an escaped newline in a segment a .. removes", b"[submodule \"x\"]\n\turl = https://h/a%0a/../x\n"),
    ("an escaped newline in the last segment but a .. that removes it", b"[submodule \"x\"]\n\turl = https://h/a%0a/..\n"),
    ("an escaped newline in a segment a .. two levels up removes", b"[submodule \"x\"]\n\turl = https://h/a/%0a/../../x\n"),
    ("an escaped newline in a segment below one a .. removes", b"[submodule \"x\"]\n\turl = https://h/a%0a/b/../x\n"),
    ("an escaped newline after a .. removed another", b"[submodule \"x\"]\n\turl = https://h/%0a/../a%0A\n"),
    ("a newline a .. removes, written in quotes", b"[submodule \"x\"]\n\turl = \"https://h/a\\n/../x\"\n"),
    ("an escaped newline in the user", b"[submodule \"x\"]\n\turl = https://u%0a@h/a/../x\n"),
    ("an escaped newline in the query after a ..", b"[submodule \"x\"]\n\turl = https://h/a/..?%0a\n"),
    ("an escaped newline in a segment a . follows", b"[submodule \"x\"]\n\turl = https://h/a%0a/.\n"),
    // The corners the crate is stricter in.
    ("a NUL in a value", b"[submodule \"x\"]\n\tpath = x\0y\n"),
    ("0xff, then a bad name", b"[submodule \"a\"]\n\tpath = x\xff\n[submodule \"..\"]\n\tpath = x\n"),
    ("0xff in a quoted path that is an option", b"[submodule \"x\"]\n\tpath = \"-x\xff\"\n"),
    // 0xff that every git reads alike: in a comment, at the end of a value, in a section's
    // name, as the first byte and as the last.
    ("0xff in a comment", b"#\xff\n"),
    ("0xff at the end of a path", b"[submodule \"x\"]\n\tpath = x\xff\n"),
    ("0xff in a section's name", b"[submodule \"..\xff\"]\n\tpath = x\n"),
    ("0xff, the first byte, then a bad name", b"\xff[submodule \"..\"]\n\tpath = x\n"),
    ("0xff, the last byte, after an update command", b"[submodule \"x\"]\n\tupdate = !x\xff"),
    // A key and a section after a 0xff, which git where `char` is signed reads with `eof` set.
    ("0xff, then a path that is an option", b"[submodule \"x\"]\n\tpath = x\xffpath = -x\n"),
    ("0xff, then a section with a bad name", b"[submodule \"x\"]\n\tpath = x\xff[submodule \"..\"]\n\tpath = y\n"),
];

/// `.gitattributes` contents.
fn attributes() -> Vec<(&'static str, Vec<u8>)> {
    vec![
        (
            "a line of 2,047 bytes",
            [&b"a".repeat(2047)[..], b"\n"].concat(),
        ),
        (
            "a line of 2,048 bytes",
            [&b"*.c text\n"[..], &b"a".repeat(2048), b"\n"].concat(),
        ),
        (
            "a long line after a NUL",
            [&b"x\0"[..], &b"a".repeat(3000)].concat(),
        ),
    ]
}

/// A tree naming one file `name` that holds `content`, with that blob.
fn file(what: &str, name: &str, content: &[u8]) -> Case {
    let id = hash(ObjectType::Blob, content);

    Case {
        what: what.to_owned(),
        kind: ObjectType::Tree,
        data: tree(&[("100644", name.as_bytes(), id)]),
        blobs: vec![content.to_vec()],
    }
}

/// `names.test.ts`'s cases, and the corners named above.
fn name_cases(b: &Base) -> Vec<Case> {
    let one = |mode: &str, name: &[u8], id| tree(&[(mode, name, id)]);
    let mut cases = Vec::new();

    for name in MODULES_NAMES {
        let what = format!("a symlink named {name}");

        cases.push(case(
            &what,
            ObjectType::Tree,
            one("120000", name.as_bytes(), b.blob),
        ));
    }

    for name in GIT_NAMES {
        let what = format!("a directory named {:?}", String::from_utf8_lossy(name));

        cases.push(case(&what, ObjectType::Tree, one("40000", name, b.tree)));
    }

    for name in MODULES_FILES {
        cases.push(file(
            &format!("a file named {name} with a bad name"),
            name,
            b"[submodule \"..\"]\n\tpath = x\n",
        ));
    }

    for name in ATTRIBUTES_NAMES {
        let what = format!("a directory named {name}");

        cases.push(case(
            &what,
            ObjectType::Tree,
            one("40000", name.as_bytes(), b.tree),
        ));
    }

    cases.push(case(
        "a name of 4,096 bytes",
        ObjectType::Tree,
        one("100644", &b"a".repeat(4096), b.blob),
    ));
    cases.push(case(
        "a name of 4,097 bytes",
        ObjectType::Tree,
        one("100644", &b"a".repeat(4097), b.blob),
    ));

    for (what, content) in MODULES {
        cases.push(file(
            &format!(".gitmodules: {what}"),
            ".gitmodules",
            content,
        ));
    }

    cases.push(file(
        "gi7eba~1 (.gitmodules on NTFS) with a name with ..",
        "gi7eba~1",
        b"[submodule \"..\"]\n\tpath = x\n",
    ));
    cases.push(file(
        ".gitmodules: 1 MiB and a byte of spaces",
        ".gitmodules",
        &vec![b' '; (1 << 20) + 1],
    ));

    for (what, content) in attributes() {
        cases.push(file(
            &format!(".gitattributes: {what}"),
            ".gitattributes",
            &content,
        ));
    }

    cases
}

/// The crate's verdict: the object passes [`check`], and if it is a tree, each special file it
/// names that the case or the base holds passes [`check_special`].
fn crate_accepts(c: &Case) -> bool {
    let blob = |id: ObjectId| {
        c.blobs
            .iter()
            .map(Vec::as_slice)
            .chain([BASE_BLOB])
            .find(|b| hash(ObjectType::Blob, b) == id)
    };

    check(c.kind, &c.data).is_ok()
        && (c.kind != ObjectType::Tree
            || special_files(&c.data)
                .all(|f| blob(f.id).is_none_or(|data| check_special(f.kind, data).is_ok())))
}

/// Each case's verdict from git and from the crate, a few cases at a time.
fn judged(template: &Git, cases: &[Case]) -> Vec<(String, Result<(), String>, bool)> {
    cases
        .chunks(8)
        .flat_map(|chunk| {
            std::thread::scope(|s| {
                let running: Vec<_> = chunk
                    .iter()
                    .map(|c| {
                        s.spawn(move || {
                            let blobs: Vec<&[u8]> = c.blobs.iter().map(Vec::as_slice).collect();

                            git_accepts(template, c.kind, &c.data, &blobs)
                        })
                    })
                    .collect();

                running
                    .into_iter()
                    .zip(chunk)
                    .map(|(git, c)| (c.what.clone(), git.join().unwrap(), crate_accepts(c)))
                    .collect::<Vec<_>>()
            })
        })
        .collect()
}

/// The cases where the crate's verdict is not git's, other than those named as such; and those
/// named whose verdicts are not as named, so a stale name fails too.
fn disagreements(verdicts: &[(String, Result<(), String>, bool)]) -> Vec<String> {
    verdicts
        .iter()
        .filter_map(|(what, said, ours)| {
            let git = &said.is_ok();

            let expected = if STRICTER.contains(&what.as_str()) {
                (true, false)
            } else if let Some((_, signed, unsigned)) = BY_PLATFORM.iter().find(|c| c.0 == what) {
                (if SIGNED_CHAR { *signed } else { *unsigned }, false)
            } else if NOT_ONE_OBJECT.contains(&what.as_str()) {
                (false, true)
            } else {
                (*git, *git)
            };

            ((*git, *ours) != expected)
                .then(|| format!("{what}: git {git} ({said:?}), the crate {ours}"))
        })
        .collect()
}

#[test]
fn agrees_with_git_fsck_on_commits_tags_and_trees_well_formed_and_not() {
    let template = Git::new();
    let base = Base::write(&template);
    let cases = object_cases(&base);
    let verdicts = judged(&template, &cases);

    assert_eq!(disagreements(&verdicts), Vec::<String>::new());
    assert_eq!(verdicts.len(), 70);
}

#[test]
fn agrees_with_git_fsck_on_every_spelling_of_the_special_names_and_on_what_the_files_say() {
    let template = Git::new();
    let base = Base::write(&template);
    let cases = name_cases(&base);
    let verdicts = judged(&template, &cases);

    assert_eq!(disagreements(&verdicts), Vec::<String>::new());
    assert_eq!(verdicts.len(), 157);
}

#[test]
fn every_named_exception_is_a_case() {
    let base = Base {
        blob: ObjectId([1; 20]),
        tree: ObjectId([2; 20]),
        commit: ObjectId([3; 20]),
    };
    let names: Vec<String> = object_cases(&base)
        .into_iter()
        .chain(name_cases(&base))
        .map(|c| c.what)
        .collect();

    for named in STRICTER
        .iter()
        .chain(BY_PLATFORM.iter().map(|c| &c.0))
        .chain(NOT_ONE_OBJECT)
    {
        assert!(names.iter().any(|n| n == named), "{named}");
    }
}
