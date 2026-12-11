# Dynamic Apps on grove-releases

Rivet's Dynamic Apps (`@rivet-dev/dynamic-apps-core` 0.3.2) with grove-releases as its release
store: every deploy is kept, one is active, and an app can be rolled back or remixed without a
rebuild. `server.ts` mounts Dynamic Apps' router at `/apps/<id>/` with `Releases`' three methods as
its hooks, over a grove instance's app actors; `demo.ts` deploys the starter app (`app/`), a changed
version, shows history and what changed, rolls back, remixes, and requests each app, with the time
of every step. `page.html` (served at `/`) does the same with buttons.

`server.ts` has no authentication: anyone who reaches its port can deploy, roll back and remix
any app, and run code in Dynamic Apps' sandbox. Run it only on a private network, as below (its
port is reached through an SSH tunnel).

Not part of grove's workspace: install it on its own, in a container, since Dynamic Apps runs
third-party code and is about 1 GB installed. Its local npm dependencies link to the packages in
`../../packages`. Run `pnpm install --frozen-lockfile` at the grove root first. The server uses
`grove-rivet/releases` for the host and watch. Run `npm run typecheck` in the demo to check
the release hooks and types against the installed Dynamic Apps package. Node CI runs
`npm ci --install-links=false --ignore-scripts` and `npm run typecheck` in this directory.
It starts no sandbox or server.

`app/.npmrc` shortens npm's fetch timeout: a build runs `npm install` in Dynamic Apps' sandbox,
which often stalled about 5 minutes on one socket with npm's default.

On the VPS, with an isolated grove instance (`scripts/dev.sh`, container `grove-rel`), the demo's
container joins the instance's network to reach its engine:

```sh
cd /root/grove-rel/demo/dynamic-apps
podman run --rm -v /root/grove-rel/packages:/w/packages:ro -v "$PWD:/w/demo/dynamic-apps" \
  -w /w/demo/dynamic-apps docker.io/library/node:22-bookworm-slim npm ci --install-links=false
podman run -d --name grove-rel-demo --memory 2g --cpus 2 --network container:grove-rel \
  -v /root/grove-rel/packages:/w/packages:ro -v /root/grove-rel/node_modules:/w/node_modules:ro \
  -v $PWD:/w/demo/dynamic-apps -w /w/demo/dynamic-apps docker.io/library/node:22-bookworm-slim npx tsx server.ts
podman exec grove-rel-demo npx tsx demo.ts                   # the demo, timed
podman exec grove-rel-demo npx tsc --noEmit                  # grove-releases' shapes against the package's types
```

The page: `ssh -L 8797:<grove-rel's address>:8797 root@<server>` (`podman inspect -f
'{{.NetworkSettings.IPAddress}}' grove-rel`), then http://127.0.0.1:8797/?app=<id>.
