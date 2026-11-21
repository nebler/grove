# Quickstart

grove on your own machine in about five minutes. You need git and Docker (or Podman). Nothing
else: Node, pnpm and the Rivet engine run inside one container.

What `scripts/quickstart.sh up` does: it builds grove's Rust Node addon with `cargo` inside a
temporary `rust:1.99.1-slim-bookworm` container, then starts a container from
`node:22-bookworm-slim`, copies the repository's committed files and the built addon into it,
installs with pnpm and starts grove's server (`packages/rivet/src/server.ts`). With no
`RIVET_ENDPOINT` set, RivetKit starts its own Rivet engine (3.1.1) in the same container. Only
git's port is published, on 127.0.0.1. Nothing is written to your checkout.
`scripts/quickstart.sh down` removes the container and everything in it.

The script uses `docker` if it finds it, and `podman` otherwise.

## 1. Start grove

From the root of your clone:

```sh
scripts/quickstart.sh up
```

It builds the Rust Node addon, installs the packages and starts grove. The first time, Docker also
pulls the Rust and Node images. You should see:

```
building the Node addon with cargo...
built crates/format-napi/grove-format.node (release)
installing and starting...
grove is up: git on http://127.0.0.1:8787/<namespace>/<repo>.git
```

## 2. Create a repository

```sh
scripts/quickstart.sh api demo create hello
```

This calls the `create` action of the namespace `demo`. It prints the new repository, with a
write token that grove made just now:

```
{
  "id": "204c1cb871a3dc54d46a5268a630cae0",
  "name": "hello",
  "description": null,
  "defaultBranch": "main",
  "remote": "http://127.0.0.1:8787/demo/hello.git",
  "token": "art_v1_..."
}
```

Copy the token into a variable. Yours is different:

```sh
TOKEN=art_v1_...
```

## 3. Clone, commit, push

```sh
git clone http://x:$TOKEN@127.0.0.1:8787/demo/hello.git
cd hello
git config user.name you && git config user.email you@example.com
echo "hello from grove" > README.md
git add README.md && git commit -m "first commit"
git push origin HEAD:main
cd ..
```

The clone warns that the repository is empty. The push ends with:

```
To http://127.0.0.1:8787/demo/hello.git
 * [new branch]      HEAD -> main
```

## 4. Fork it

```sh
scripts/quickstart.sh api demo fork hello hello-fork
```

The fork is Rivet's copy-on-write fork of the repository's actor. Nothing is copied.
`forkMs` is how long it took on the server. The command itself takes about two seconds, most of
it starting the API client:

```
{
  "id": "8fb082912e8a65f235562f4aea8185df",
  "name": "hello-fork",
  "description": null,
  "defaultBranch": "main",
  "remote": "http://127.0.0.1:8787/demo/hello-fork.git",
  "token": "art_v1_...",
  "forkedFrom": "hello",
  "mode": "fork",
  "forkMs": 437
}
```

The fork has its own token and remote. You can clone it the same way as in step 3.

## 5. Read without git

The same API reads files and history. Here, from the fork:

```sh
scripts/quickstart.sh api demo/hello-fork read main README.md
scripts/quickstart.sh api demo/hello-fork log main
```

```
hello from grove

[
  {
    "oid": "b7dfb16da4843c6815b94593c8cbca426cd3f0ca",
    "tree": "ba6c229c7f22b79e78a90ebb9bd5c04905a5dd25",
    "parents": [],
    "author": "you <you@example.com> 1795012855 +0000",
    "committer": "you <you@example.com> 1795012855 +0000",
    "message": "first commit\n"
  }
]
```

Cloudflare's shapes of the same reads are `artifactsReadFile` and `artifactsLog`, for example
`scripts/quickstart.sh api demo/hello artifactsLog '{"limit":5}'`.

## 6. Stop and clean up

```sh
scripts/quickstart.sh down
rm -rf hello
```

```
grove-qs removed
```

That removes the container with grove, its engine and every repository. The node image stays;
`docker rmi node:22-bookworm-slim` removes it too.

## If something goes wrong

1. **Port 8787 is taken.** `up` fails with "address already in use". Run
   `GROVE_QS_PORT=8790 scripts/quickstart.sh up` and use 8790 in the git URLs.
2. **Docker isn't running.** `up` fails with "Cannot connect to the Docker daemon" (on a Mac with
   Podman: "Cannot connect to Podman"). Start Docker Desktop, or run `podman machine start`.
3. **`up` stops or never says "grove is up".** `scripts/quickstart.sh logs` shows the container's
   last lines. Usually pnpm could not download the packages (no network or a proxy), or the
   container ran out of memory: give Docker at least 2 GB. Then `scripts/quickstart.sh down` and
   `up` again.

## Notes

- Your ids, hashes, dates and times differ from the ones shown.
- Tested on Linux arm64 with Podman. The node image and the engine come for both amd64 and
  arm64; on another machine the first `up` may take a little longer or shorter.
- The token in the clone's URL is stored in `hello/.git/config`. It only works against this
  local grove, which `down` removes.
