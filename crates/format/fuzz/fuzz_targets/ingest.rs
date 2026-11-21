#![no_main]

use grove_format::object::{ObjectId, ObjectType, hash};
use grove_format::pack::{
    Arrival, Batch, Content, Encoding, Ingest, IngestError, Limits, Next, ReadError, Reader, Step,
};
use grove_format::zlib;
use libfuzzer_sys::fuzz_target;
use sha1::{Digest, Sha1};

const LIMITS: Limits = Limits {
    max_pack_bytes: 12 << 10,
    max_object_bytes: 64 << 10,
    max_objects: 64,
    max_total_bytes: 1 << 20,
    max_base_bytes: 256 << 10,
};

const BUDGETS: [usize; 8] = [0, 1, 64, 512, 4096, 16 << 10, 64 << 10, usize::MAX];

const TRAILER: usize = 20;

fn version(v: usize) -> Vec<u8> {
    let mut text = String::new();

    for i in 0..400 {
        if v > 0 && i == 50 * v {
            text.push_str(&format!("edited {v}\n"));
        } else {
            text.push_str(&format!("line {i}\n"));
        }
    }

    text.into_bytes()
}

fn answer(answers: u8, asked: u32, id: ObjectId) -> Option<Vec<u8>> {
    let bases: Vec<(ObjectId, Vec<u8>)> = (0..3)
        .map(version)
        .map(|data| (hash(ObjectType::Blob, &data), data))
        .collect();
    let known = bases.iter().find(|(base, _)| *base == id);
    let other = bases.iter().find(|(base, _)| *base != id);

    match ((answers >> (2 * (asked % 4))) & 3, known, other) {
        (1 | 3, Some((_, data)), _) | (2, _, Some((_, data))) => Some(data.clone()),
        _ => None,
    }
}

type Kept = (
    ObjectId,
    ObjectType,
    usize,
    Option<Vec<u8>>,
    Option<(ObjectId, usize, Vec<u8>)>,
    Option<Vec<u8>>,
);

fn by_reader(
    pack: &[u8],
    given_as: ObjectType,
    answers: u8,
) -> (Vec<Kept>, Result<u32, ReadError>) {
    let mut kept = Vec::new();
    let mut reader = match Reader::new(pack, LIMITS) {
        Ok(reader) => reader,
        Err(error) => return (kept, Err(error)),
    };
    let mut asked = 0;

    loop {
        match reader.next(pack) {
            Ok(Step::Object(o)) => {
                let (z, delta) = match o.encoding {
                    Some(Encoding::Whole(z)) => (Some(pack[z].to_vec()), None),
                    Some(Encoding::Delta(d)) => (None, Some((d.base, d.size, pack[d.z].to_vec()))),
                    None => (None, None),
                };
                let data = (o.kind != ObjectType::Blob).then(|| o.data.clone());

                kept.push((o.id, o.kind, o.data.len(), z, delta, data));
            }
            Ok(Step::NeedBase(id)) => {
                let answered = match answer(answers, asked, id) {
                    Some(data) => reader.give_base(given_as, &data),
                    None => reader.no_base(),
                };

                asked += 1;

                if let Err(error) = answered {
                    return (kept, Err(error));
                }
            }
            Ok(Step::Done(count)) => return (kept, Ok(count)),
            Err(error) => return (kept, Err(error)),
        }
    }
}

fn by_ingest(
    pack: &[u8],
    given_as: ObjectType,
    answers: u8,
    budget: usize,
) -> (Vec<Kept>, Result<u32, IngestError>, u64) {
    let mut kept = Vec::new();
    let mut ingest = Ingest::new(pack, LIMITS);
    let mut asked = 0;

    for _ in 0..=2 * LIMITS.max_objects + 1 {
        let Batch { objects, next } = match ingest.step(pack, budget) {
            Ok(batch) => batch,
            Err(error) => {
                assert_eq!(ingest.step(pack, budget), Err(error));
                return (kept, Err(error), ingest.charged());
            }
        };
        let bytes: usize = objects.iter().map(|o| o.bytes().unwrap()).sum();

        assert!(
            bytes <= budget || objects.len() == 1,
            "{bytes} bytes over {budget}"
        );

        for o in objects {
            let z = match &o.arrival {
                Arrival::Whole => Some(o.z.clone()),
                Arrival::Delta(_) | Arrival::OwnBase => None,
            };
            let data = o.content.data().map(<[u8]>::to_vec);

            assert_eq!(o.content.data().is_none(), o.content == Content::Blob);

            let inflated = zlib::inflate(&o.z, o.size).unwrap();

            assert_eq!(inflated.used, o.z.len());
            assert_eq!(hash(o.content.kind(), &inflated.data), o.id);

            let delta = match o.arrival {
                Arrival::Delta(d) => Some((d.base, d.size, d.z)),
                Arrival::Whole | Arrival::OwnBase => None,
            };

            kept.push((o.id, o.content.kind(), o.size, z, delta, data));
        }

        match next {
            Next::More => {}
            Next::NeedBase(id) => {
                let answered = match answer(answers, asked, id) {
                    Some(data) => ingest.give_base(given_as, &data),
                    None => ingest.no_base(),
                };

                asked += 1;

                if let Err(error) = answered {
                    return (kept, Err(error), ingest.charged());
                }
            }
            Next::Done(count) => return (kept, Ok(count), ingest.charged()),
        }
    }

    panic!(
        "more steps than a pack of {} entries takes",
        LIMITS.max_objects
    );
}

fuzz_target!(|input: &[u8]| {
    let [flags, answers, pack @ ..] = input else {
        return;
    };
    let mut pack = pack.to_vec();

    if flags & 1 == 1 && pack.len() >= TRAILER {
        let end = pack.len() - TRAILER;
        let sum = Sha1::digest(&pack[..end]);

        pack[end..].copy_from_slice(&sum);
    }

    let given_as = [
        ObjectType::Blob,
        ObjectType::Commit,
        ObjectType::Tree,
        ObjectType::Tag,
    ][usize::from((flags >> 1) & 3)];
    let budget = BUDGETS[usize::from(flags >> 5)];
    let (alone, ended) = by_reader(&pack, given_as, *answers);
    let (ingested, ingest_ended, _) = by_ingest(&pack, given_as, *answers, budget);
    assert!(ingested.len() <= alone.len());

    assert_eq!(ingested[..], alone[..ingested.len()]);
    assert_eq!(ingest_ended, ended.map_err(IngestError::Read));

    if ended.is_ok() {
        assert_eq!(ingested.len(), alone.len());
    }
});
