//! Writes objects the fuzzer chooses into a pack with the crate's writer, some of them as deltas
//! on an earlier one, reads the pack back with its reader, and checks that the same objects come
//! out: as many, with the same ids, types and data, in the order written.
//!
//! An input is a flag byte (bit 0: allow ofs-deltas, so a delta on an object written earlier is
//! an ofs-delta rather than a ref-delta), then objects, each a type byte, two bytes of length,
//! lowest first, and that many bytes of data, or what is left. The type byte's low two bits are
//! the object's type; bit 2 writes it as a delta on an earlier object, the one the other five
//! bits pick, and then the object is of that one's type, as a delta's result is of its base's.
//!
//! The deltas are made here by a small encoder: copies of the prefix the object shares with its
//! base, then the rest inserted.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{Entry, Limits, Reader, Step, Writer};
use grove_format::zlib::deflate;
use libfuzzer_sys::fuzz_target;

/// The most objects one input makes.
const MOST: usize = 64;

/// Limits the objects an input makes are always within: objects of at most 64 KiB, and deltas
/// a little more (an insert takes a byte for each 127); every object held as a base at once,
/// under two keys. The pack of them, made from an input of at most the 16 KiB fuzz.sh lets one
/// take, is far under 1 MiB.
const LIMITS: Limits = Limits {
    max_pack_bytes: 1 << 20,
    max_object_bytes: 1 << 17,
    max_objects: MOST as u32,
    max_total_bytes: 1 << 26,
    max_base_bytes: 1 << 24,
};

/// An object to write: its id, type and data, and for a delta the index of its base.
struct Object<'a> {
    id: ObjectId,
    kind: ObjectType,
    data: &'a [u8],
    base: Option<usize>,
}

fuzz_target!(|input: &[u8]| {
    let [flags, rest @ ..] = input else {
        return;
    };
    let mut rest = rest;
    let mut objects: Vec<Object<'_>> = Vec::new();

    while let &[byte, low, high, ref after @ ..] = rest {
        let len = usize::from(u16::from_le_bytes([low, high])).min(after.len());
        let (data, after) = after.split_at(len);
        let base = (byte & 4 != 0 && !objects.is_empty())
            .then(|| usize::from(byte >> 3) % objects.len());
        let kind = match base {
            Some(base) => objects[base].kind,
            None => [
                ObjectType::Commit,
                ObjectType::Tree,
                ObjectType::Blob,
                ObjectType::Tag,
            ][usize::from(byte & 3)],
        };

        objects.push(Object {
            id: hash(kind, data),
            kind,
            data,
            base,
        });
        rest = after;

        if objects.len() == MOST {
            break;
        }
    }

    // Each object's delta, if it is written as one, and the zlib stream written.
    let deltas: Vec<Option<Vec<u8>>> = objects
        .iter()
        .map(|o| {
            o.base
                .map(|base| delta(objects[base].data, o.data))
                // git refuses a delta of fewer than 4 bytes: such an object is written whole.
                .filter(|delta| delta.len() >= 4)
        })
        .collect();
    let zs: Vec<Vec<u8>> = objects
        .iter()
        .zip(&deltas)
        .map(|(o, delta)| deflate(delta.as_deref().unwrap_or(o.data)).unwrap())
        .collect();
    let (mut writer, header) = Writer::new(objects.len() as u32, flags & 1 == 1);
    let mut pack = header.to_vec();

    for ((o, delta), z) in objects.iter().zip(&deltas).zip(&zs) {
        let entry = match (o.base, delta) {
            (Some(base), Some(delta)) => Entry::Delta {
                id: o.id,
                base: objects[base].id,
                size: delta.len(),
                z,
            },
            _ => Entry::Whole {
                id: o.id,
                kind: o.kind,
                size: o.data.len(),
                z,
            },
        };

        for part in writer.entry(&entry).unwrap().parts() {
            pack.extend_from_slice(part);
        }
    }

    pack.extend(writer.finish().unwrap());

    let mut reader = Reader::new(&pack, LIMITS).unwrap();
    let mut read = Vec::new();

    loop {
        match reader.next().unwrap() {
            Step::Object(o) => read.push((o.id, o.kind, o.data)),
            Step::NeedBase(id) => panic!("a pack whose bases are all in it asked for {id}"),
            Step::Done(count) => {
                assert_eq!(count as usize, objects.len());
                break;
            }
        }
    }

    let written: Vec<_> = objects
        .iter()
        .map(|o| (o.id, o.kind, o.data.to_vec()))
        .collect();

    assert_eq!(read, written);
});

/// A delta that makes `target` from `base`: copies of the prefix they share, at most 65,535
/// bytes each, then the rest of `target` inserted, at most 127 bytes an insert.
fn delta(base: &[u8], target: &[u8]) -> Vec<u8> {
    let shared = base.iter().zip(target).take_while(|(a, b)| a == b).count();
    let mut out = [varint(base.len()), varint(target.len())].concat();
    let mut at = 0;

    while at < shared {
        let len = (shared - at).min(0xffff);
        // A copy with all four offset bytes and two size bytes.
        let [o0, o1, o2, o3] = (at as u32).to_le_bytes();
        let [s0, s1] = (len as u16).to_le_bytes();

        out.extend([0x80 | 0x0f | 0x30, o0, o1, o2, o3, s0, s1]);
        at += len;
    }

    for chunk in target[shared..].chunks(127) {
        out.push(chunk.len() as u8);
        out.extend_from_slice(chunk);
    }

    out
}

/// A git varint, 7 bits a byte, lowest first.
fn varint(mut n: usize) -> Vec<u8> {
    let mut out = Vec::new();

    while n >= 0x80 {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }

    out.push(n as u8);
    out
}
