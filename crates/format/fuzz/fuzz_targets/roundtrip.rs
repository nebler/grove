//! Writes objects the fuzzer chooses into a pack with the crate's writer, reads the pack back
//! with its reader, and checks that the same objects come out: as many, with the same ids, types
//! and data, in the order written.
//!
//! An input is a flag byte (bit 0: allow ofs-deltas, which a pack of whole objects never uses),
//! then objects, each a type byte (its low two bits), two bytes of length, lowest first, and
//! that many bytes of data, or what is left.
//!
//! This file may panic: a panic here is the fuzzer's finding.
#![no_main]

use grove_format::object::{ObjectType, hash};
use grove_format::pack::{Entry, Limits, Reader, Step, Writer};
use grove_format::zlib::deflate;
use libfuzzer_sys::fuzz_target;

/// The most objects one input makes.
const MOST: usize = 64;

/// Limits the objects an input makes are always within.
const LIMITS: Limits = Limits {
    max_object_bytes: 1 << 16,
    max_objects: MOST as u32,
    max_total_bytes: 1 << 24,
    max_base_bytes: 1 << 20,
};

fuzz_target!(|input: &[u8]| {
    let [flags, rest @ ..] = input else {
        return;
    };
    let mut rest = rest;
    let mut objects = Vec::new();

    while let &[kind, low, high, ref after @ ..] = rest {
        let kind = [
            ObjectType::Commit,
            ObjectType::Tree,
            ObjectType::Blob,
            ObjectType::Tag,
        ][usize::from(kind & 3)];
        let len = usize::from(u16::from_le_bytes([low, high])).min(after.len());
        let (data, after) = after.split_at(len);

        objects.push((hash(kind, data), kind, data));
        rest = after;

        if objects.len() == MOST {
            break;
        }
    }

    let zs: Vec<Vec<u8>> = objects
        .iter()
        .map(|(_, _, data)| deflate(data).unwrap())
        .collect();
    let (mut writer, header) = Writer::new(objects.len() as u32, flags & 1 == 1);
    let mut pack = header.to_vec();

    for ((id, kind, data), z) in objects.iter().zip(&zs) {
        let entry = Entry::Whole {
            id: *id,
            kind: *kind,
            size: data.len(),
            z,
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
            Step::NeedBase(id) => panic!("a pack of whole objects asked for {id}"),
            Step::Done(count) => {
                assert_eq!(count as usize, objects.len());
                break;
            }
        }
    }

    let written: Vec<_> = objects
        .iter()
        .map(|&(id, kind, data)| (id, kind, data.to_vec()))
        .collect();

    assert_eq!(read, written);
});
