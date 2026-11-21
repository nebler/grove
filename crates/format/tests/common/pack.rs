//! Builds pack fixtures for readers and graph walks without requiring git.
#![allow(clippy::arithmetic_side_effects, clippy::cast_possible_truncation)]

use grove_format::object::{ObjectId, ObjectType};
use sha1::{Digest, Sha1};
use std::collections::BTreeMap;

/// A whole object or delta with its borrowed compressed bytes.
#[derive(Clone, Copy)]
pub(crate) enum Entry<'a> {
    Whole {
        id: ObjectId,
        kind: ObjectType,
        size: usize,
        z: &'a [u8],
    },
    Delta {
        id: ObjectId,
        base: ObjectId,
        size: usize,
        z: &'a [u8],
    },
}

pub(crate) fn write_pack(entries: &[Entry<'_>], ofs: bool) -> Vec<u8> {
    let mut out = Vec::from(b"PACK");
    let mut offsets: BTreeMap<ObjectId, usize> = BTreeMap::new();

    out.extend(2u32.to_be_bytes());
    out.extend((entries.len() as u32).to_be_bytes());

    for &entry in entries {
        let at = out.len();
        let (id, z) = match entry {
            Entry::Whole { id, kind, size, z } => {
                let code = match kind {
                    ObjectType::Commit => 1,
                    ObjectType::Tree => 2,
                    ObjectType::Blob => 3,
                    ObjectType::Tag => 4,
                };
                header(&mut out, code, size);
                (id, z)
            }
            Entry::Delta { id, base, size, z } => {
                if let Some(&before) = offsets.get(&base) {
                    header(&mut out, 6, size);
                    let mut back = at - before;
                    let mut distance = vec![(back & 127) as u8];

                    while back >= 128 {
                        back = (back >> 7) - 1;
                        distance.push((back & 127) as u8 | 128);
                    }

                    out.extend(distance.into_iter().rev());
                } else {
                    header(&mut out, 7, size);
                    out.extend(base.0);
                }

                (id, z)
            }
        };

        if ofs {
            offsets.insert(id, at);
        }

        out.extend(z);
    }

    out.extend(Sha1::digest(&out));
    out
}

fn header(out: &mut Vec<u8>, code: u8, size: usize) {
    let mut byte = (code << 4) | (size & 15) as u8;
    let mut rest = size >> 4;

    while rest != 0 {
        out.push(byte | 128);
        byte = (rest & 127) as u8;
        rest >>= 7;
    }

    out.push(byte);
}
