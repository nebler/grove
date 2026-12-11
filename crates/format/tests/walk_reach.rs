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

use common::{Git, Objects};
use grove_format::object::{ObjectId, ObjectType};
use grove_format::walk::{Ask, Found, Limits, Reach, Read, Scope, Verdict};
use std::collections::BTreeSet;

const NO_LIMIT: Limits = Limits {
    max_bytes: usize::MAX,
};

#[derive(Clone, Copy)]
enum Order {
    AsAsked,
    Reversed,
}

struct Caller<'a> {
    objects: &'a Objects,
    refs: &'a [ObjectId],
    scope: Scope,
    max_ids: usize,
    order: Order,
    bodies: usize,
}

struct Walked {
    asked: Vec<Vec<ObjectId>>,
    reach: Reach,
}

impl Caller<'_> {
    fn new<'a>(objects: &'a Objects, refs: &'a [ObjectId], scope: Scope) -> Caller<'a> {
        Caller {
            objects,
            refs,
            scope,
            max_ids: 400,
            order: Order::AsAsked,
            bodies: usize::MAX,
        }
    }

    fn found(&mut self, id: &ObjectId) -> Found<'_> {
        let Some((kind, body)) = self.objects.get(id) else {
            return Found::Missing;
        };
        let read = match (kind, self.scope) {
            (ObjectType::Commit, _) => Read::Commit,
            (ObjectType::Tag, _) => Read::Tag,
            (ObjectType::Tree, Scope::Everything) => Read::Tree,
            (ObjectType::Tree, Scope::History) | (ObjectType::Blob, _) => {
                return Found::Unread(*kind);
            }
        };

        if self.bodies == 0 {
            return Found::Spent;
        }

        self.bodies -= 1;
        Found::Body(read, body)
    }

    fn walk(mut self, targets: &[ObjectId]) -> Walked {
        let mut reach = match self.scope {
            Scope::History => Reach::history(targets, NO_LIMIT).unwrap(),
            Scope::Everything => Reach::everything(NO_LIMIT),
        };

        for page in self.refs.chunks(2) {
            let all = reach.tips(page).unwrap();

            if all && matches!(self.scope, Scope::History) {
                break;
            }
        }

        let mut asked = Vec::new();
        let mut held = Vec::new();

        loop {
            match reach.step(self.max_ids).unwrap() {
                Ask::Look(ids) => {
                    asked.push(ids.to_vec());
                    held.extend_from_slice(ids);

                    if matches!(self.order, Order::Reversed) {
                        continue;
                    }
                }
                Ask::Wait => held.reverse(),
                Ask::Done => break,
            }

            for id in std::mem::take(&mut held) {
                let found = self.found(&id);

                reach.answer(id, found).unwrap();
            }
        }

        Walked { asked, reach }
    }
}

fn listed(git: &Git, args: &[&str]) -> BTreeSet<ObjectId> {
    git.run(args)
        .lines()
        .filter_map(|l| ObjectId::from_hex(l.split(' ').next()?.as_bytes()))
        .collect()
}

fn refs_of(git: &Git) -> Vec<ObjectId> {
    git.run(&["for-each-ref", "--format=%(objectname)"])
        .lines()
        .map(|l| ObjectId::from_hex(l.as_bytes()).unwrap())
        .collect()
}

fn history_by_git(git: &Git) -> BTreeSet<ObjectId> {
    let mut reached = listed(git, &["rev-list", "--objects", "--all", "--filter=tree:0"]);
    let tags: Vec<ObjectId> = reached
        .iter()
        .filter(|id| git.run(&["cat-file", "-t", &id.to_hex()]) == "tag")
        .copied()
        .collect();

    for tag in tags {
        let text = git.run(&["cat-file", "tag", &tag.to_hex()]);
        let object = text
            .lines()
            .next()
            .unwrap()
            .strip_prefix("object ")
            .unwrap();

        reached.insert(ObjectId::from_hex(object.as_bytes()).unwrap());
    }

    reached.extend(refs_of(git));
    reached
}

fn rich() -> Git {
    let git = Git::new();

    git.write("a", b"a\n");
    git.commit("one");
    git.run(&["checkout", "-q", "-b", "side"]);
    git.write("s/x", b"side\n");
    git.commit("side");
    git.run(&["checkout", "-q", "main"]);
    git.write("d/b", b"b\n");
    git.commit("two");
    git.run(&["merge", "-q", "--no-ff", "-m", "merge", "side"]);
    git.run(&[
        "update-index",
        "--add",
        "--cacheinfo",
        "160000,1111111111111111111111111111111111111111,sub",
    ]);
    git.run(&["commit", "-q", "-m", "submodule"]);
    git.run(&["tag", "-a", "t1", "-m", "t1", "main~1"]);
    git.run(&["tag", "-a", "t2", "-m", "t2", "t1"]);
    git.run(&["tag", "-a", "tt", "-m", "tt", "main~2^{tree}"]);
    git.run(&["tag", "-a", "tb", "-m", "tb", "main:a"]);
    git.run(&["update-ref", "refs/tags/lt", "main^{tree}"]);
    git.write("gone", b"gone\n");
    git.commit("reset away");
    git.run(&["reset", "-q", "--hard", "main~1"]);
    git.run_with(b"alone\n", &["hash-object", "-w", "--stdin"]);

    git
}

fn every_id(objects: &Objects) -> Vec<ObjectId> {
    objects
        .keys()
        .copied()
        .chain([ObjectId([0x11; 20]), ObjectId([0xee; 20])])
        .collect()
}

#[test]
fn over_history_reaches_what_git_lists_of_commits_and_tags_and_what_the_tags_name() {
    let git = rich();
    let objects = git.objects();
    let refs = refs_of(&git);
    let want = history_by_git(&git);
    let targets = every_id(&objects);

    assert!(want.contains(&git.id("tt^{tree}")) && want.contains(&git.id("tb^{}")));
    assert!(!want.contains(&git.id("main:d")));

    for (max_ids, order) in [
        (1, Order::AsAsked),
        (400, Order::AsAsked),
        (1, Order::Reversed),
        (400, Order::Reversed),
    ] {
        let caller = Caller {
            max_ids,
            order,
            ..Caller::new(&objects, &refs, Scope::History)
        };
        let walked = caller.walk(&targets);
        let reached: BTreeSet<ObjectId> = targets
            .iter()
            .filter(|t| walked.reach.reached(t).unwrap())
            .copied()
            .collect();

        assert_eq!(reached, want, "{max_ids} at a time");
    }
}

#[test]
fn over_everything_reaches_what_rev_list_objects_lists() {
    let git = rich();
    let objects = git.objects();
    let refs = refs_of(&git);
    let want = listed(&git, &["rev-list", "--objects", "--all"]);
    let targets = every_id(&objects);

    assert!(want.contains(&git.id("main:d")) && want.contains(&git.id("tb^{}")));

    for (max_ids, order) in [
        (1, Order::AsAsked),
        (400, Order::AsAsked),
        (1, Order::Reversed),
        (400, Order::Reversed),
    ] {
        let caller = Caller {
            max_ids,
            order,
            ..Caller::new(&objects, &refs, Scope::Everything)
        };
        let walked = caller.walk(&targets);
        let reached: BTreeSet<ObjectId> = targets
            .iter()
            .filter(|t| walked.reach.reached(t).unwrap())
            .copied()
            .collect();
        let asked: BTreeSet<ObjectId> = walked.asked.concat().into_iter().collect();

        assert_eq!(reached, want, "{max_ids} at a time");
        let blobs: BTreeSet<ObjectId> = asked
            .iter()
            .filter(|id| objects[*id].0 == ObjectType::Blob)
            .copied()
            .collect();

        assert!(
            blobs.is_subset(&BTreeSet::from([git.id("main:a")])),
            "{max_ids} at a time"
        );
    }
}

fn octopus() -> Git {
    let git = Git::new();

    git.commit("root");

    for branch in ["p1", "p2", "p3"] {
        git.run(&["checkout", "-q", "-b", branch, "main"]);
        git.write(branch, b"q\n");
        git.commit(&format!("q of {branch}"));
        git.write(branch, b"p\n");
        git.commit(branch);
    }

    let tree = git.run(&["write-tree"]);
    let parents = ["p1", "p2", "p3"].map(|b| git.run(&["rev-parse", b]));
    let octopus = git.run(&[
        "commit-tree",
        &tree,
        "-m",
        "octopus",
        "-p",
        &parents[0],
        "-p",
        &parents[1],
        "-p",
        &parents[2],
    ]);

    git.run(&["checkout", "-q", "main"]);
    git.run(&["update-ref", "refs/heads/main", &octopus]);
    git.run(&["branch", "-q", "-D", "p1", "p2", "p3"]);

    git
}

#[test]
fn hands_out_a_level_whole_before_the_next_in_the_order_its_ids_were_met() {
    let git = octopus();
    let objects = git.objects();
    let refs = refs_of(&git);
    let ids = |revs: &[&str]| revs.iter().map(|r| git.id(r)).collect::<Vec<_>>();
    let nowhere = [ObjectId([0x11; 20])];

    let by_two = Caller {
        max_ids: 2,
        ..Caller::new(&objects, &refs, Scope::History)
    }
    .walk(&nowhere);

    assert_eq!(
        by_two.asked,
        [
            ids(&["main"]),
            ids(&["main^1", "main^2"]),
            ids(&["main^3"]),
            ids(&["main^1~1", "main^2~1"]),
            ids(&["main^3~1"]),
            ids(&["main^1~2"]),
        ]
    );

    let reversed = Caller {
        order: Order::Reversed,
        ..Caller::new(&objects, &refs, Scope::History)
    }
    .walk(&nowhere);

    assert_eq!(
        reversed.asked,
        [
            ids(&["main"]),
            ids(&["main^1", "main^2", "main^3"]),
            ids(&["main^3~1", "main^2~1", "main^1~1"]),
            ids(&["main^1~2"]),
        ]
    );
    assert_eq!(reversed.reach.reached(&nowhere[0]), Ok(false));
}

#[test]
fn over_history_stops_at_the_end_of_the_level_in_which_every_target_is_met() {
    let git = octopus();
    let objects = git.objects();
    let refs = refs_of(&git);
    let walked = Caller::new(&objects, &refs, Scope::History).walk(&[git.id("main^2~1")]);

    assert_eq!(
        walked.asked,
        [
            vec![git.id("main")],
            vec![git.id("main^1"), git.id("main^2"), git.id("main^3")],
        ]
    );
    assert!(walked.reach.reached(&git.id("main^2~1")).unwrap());
    assert!(walked.reach.reached(&git.id("main^1~1")).unwrap());
    assert!(!walked.reach.reached(&git.id("main^1~2")).unwrap());
}

#[test]
fn a_spent_budget_stops_the_walk_where_it_runs_out() {
    let git = Git::new();

    for n in 0..6 {
        git.commit(&n.to_string());
    }

    let objects = git.objects();
    let refs = refs_of(&git);
    let root = git.id("main~5");

    for k in 0..=6 {
        let walked = Caller {
            bodies: k,
            ..Caller::new(&objects, &refs, Scope::History)
        }
        .walk(&[root]);

        for i in 0..6 {
            let rev = format!("main~{i}");

            assert_eq!(
                walked.reach.reached(&git.id(&rev)).unwrap(),
                i <= k,
                "{k} bodies, {rev}"
            );
        }
    }

    let git = octopus();
    let objects = git.objects();
    let refs = refs_of(&git);
    let walked = Caller {
        bodies: 2,
        ..Caller::new(&objects, &refs, Scope::History)
    }
    .walk(&[ObjectId([0x11; 20])]);
    let met: Vec<bool> = ["main^1~1", "main^2", "main^2~1", "main^3", "main^3~1"]
        .iter()
        .map(|r| walked.reach.reached(&git.id(r)).unwrap())
        .collect();

    assert_eq!(met, [true, true, false, true, false]);
}

#[test]
fn a_missing_object_is_reached_and_nothing_below_it() {
    let git = Git::new();

    for n in 0..4 {
        git.commit(&n.to_string());
    }

    let mut objects = git.objects();
    let refs = refs_of(&git);

    objects.remove(&git.id("main~2"));

    for scope in [Scope::History, Scope::Everything] {
        let walked = Caller::new(&objects, &refs, scope).walk(&[git.id("main~3")]);

        assert!(walked.reach.reached(&git.id("main~2")).unwrap());
        assert!(!walked.reach.reached(&git.id("main~3")).unwrap());
    }
}

#[test]
fn a_target_no_ref_reaches_is_not_reached_after_the_whole_history() {
    let git = rich();
    let objects = git.objects();
    let refs = refs_of(&git);
    let gone = git.id("HEAD@{1}");
    let walked = Caller::new(&objects, &refs, Scope::History).walk(&[gone, git.id("main")]);
    let commits = listed(&git, &["rev-list", "--all"]);
    let asked: BTreeSet<ObjectId> = walked.asked.concat().into_iter().collect();

    assert!(!walked.reach.reached(&gone).unwrap());
    assert!(walked.reach.reached(&git.id("main")).unwrap());
    assert!(commits.is_subset(&asked));
}

#[test]
fn the_work_grows_with_the_graph_not_with_the_paths_through_it() {
    let git = Git::new();
    let tree = git.run(&["write-tree"]);
    let commit = |parents: &[&str], message: &str| {
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message];

        for p in parents {
            args.extend(["-p", p]);
        }

        git.run(&args)
    };
    let mut tip = commit(&[], "root");

    for n in 0..20 {
        let a = commit(&[&tip], &format!("a{n}"));
        let b = commit(&[&tip], &format!("b{n}"));

        tip = commit(&[&a, &b], &format!("c{n}"));
    }

    git.run(&["update-ref", "refs/heads/main", &tip]);

    let objects = git.objects();
    let refs = refs_of(&git);
    let walked = Caller::new(&objects, &refs, Scope::History).walk(&[ObjectId([0x11; 20])]);

    assert_eq!(walked.reach.work(), 1 + 61 + 20 * 2 + 40);
    assert_eq!(walked.asked.concat().len(), 61);
}

#[test]
fn over_everything_a_tag_that_says_blob_of_a_tree_is_followed_as_the_tree_it_is() {
    let git = Git::new();

    git.write("a", b"a\n");
    git.commit("one");

    let blob = git.run_with(b"hidden\n", &["hash-object", "-w", "--stdin"]);
    let dir = git.run_with(format!("100644 blob {blob}\tf\n").as_bytes(), &["mktree"]);
    let top = git.run_with(format!("040000 tree {dir}\td\n").as_bytes(), &["mktree"]);
    let text = format!("object {top}\ntype blob\ntag lie\ntagger t <t@t> 1 +0000\n\nm\n");
    let lie = git.run_with(
        text.as_bytes(),
        &["hash-object", "-t", "tag", "-w", "--literally", "--stdin"],
    );

    git.run(&["update-ref", "refs/tags/lie", &lie]);

    assert!(
        git.try_bytes(b"", &["rev-list", "--objects", "--all"])
            .is_err()
    );

    let mut want = listed(&git, &["rev-list", "--objects", "main"]);

    want.extend([&lie, &top, &dir, &blob].map(|h| ObjectId::from_hex(h.as_bytes()).unwrap()));

    let objects = git.objects();
    let refs = refs_of(&git);
    let targets = every_id(&objects);
    let walked = Caller::new(&objects, &refs, Scope::Everything).walk(&targets);
    let reached: BTreeSet<ObjectId> = targets
        .iter()
        .filter(|t| walked.reach.reached(t).unwrap())
        .copied()
        .collect();

    assert_eq!(reached, want);
}

fn for_gc() -> Git {
    let git = rich();

    git.write("deep/er/only", b"only here\n");
    git.commit("deep");
    git.run(&["checkout", "-q", "-b", "gone"]);
    git.write("gone/x/y", b"gone\n");
    git.commit("gone");
    git.run(&["checkout", "-q", "main"]);
    git.run(&["branch", "-q", "-D", "gone"]);

    let tree = git.run(&["rev-parse", "main^{tree}"]);
    let mut parent = git.run(&["rev-parse", "main"]);

    for i in 0..40 {
        let message = format!("same tree {i}");

        parent = git.run(&["commit-tree", &tree, "-p", &parent, "-m", &message]);
    }

    git.run(&["update-ref", "refs/heads/shared", &parent]);

    let main = git.run(&["rev-parse", "main"]);
    let refs: String = (0..2000)
        .map(|i| format!("create refs/tags/n{i} {main}\n"))
        .collect();

    git.run_with(refs.as_bytes(), &["update-ref", "--stdin"]);
    git
}

fn unreachable_by_git(git: &Git) -> BTreeSet<ObjectId> {
    git.run(&["fsck", "--unreachable", "--no-reflogs", "--no-progress"])
        .lines()
        .filter_map(|l| match l.split(' ').collect::<Vec<_>>()[..] {
            ["unreachable", _, id] => ObjectId::from_hex(id.as_bytes()),
            _ => None,
        })
        .collect()
}

#[test]
fn gc_keeps_what_rev_list_objects_lists_and_calls_dead_what_fsck_finds_unreachable() {
    let git = for_gc();
    let objects = git.objects();
    let refs = refs_of(&git);
    let kept = listed(&git, &["rev-list", "--objects", "--all"]);
    let dead = unreachable_by_git(&git);

    for gone in ["gone", "gone/x", "gone/x/y"] {
        let id = git.run(&["rev-parse", &format!("HEAD@{{1}}:{gone}")]);

        assert!(
            dead.contains(&ObjectId::from_hex(id.as_bytes()).unwrap()),
            "{gone}"
        );
    }

    assert!(kept.contains(&git.id("main:deep/er/only")) && refs.len() > 2000);
    assert_eq!(kept.len() + dead.len(), objects.len());

    for (max_ids, order) in [(400, Order::AsAsked), (1, Order::Reversed)] {
        let caller = Caller {
            max_ids,
            order,
            ..Caller::new(&objects, &refs, Scope::Everything)
        };
        let mut reach = caller.walk(&[]).reach;
        let mut verdict = |want: Verdict| -> BTreeSet<ObjectId> {
            objects
                .iter()
                .filter(|(id, (kind, _))| reach.mark(id, *kind).unwrap() == want)
                .map(|(id, _)| *id)
                .collect()
        };

        assert_eq!(verdict(Verdict::Live), kept, "{max_ids} at a time");
        assert_eq!(verdict(Verdict::Dead), dead, "{max_ids} at a time");
    }
}
