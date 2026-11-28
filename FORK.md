# Fork notes: patrickdundas/tracker-tracker

Fork of [jordanlambrecht/tracker-tracker](https://github.com/jordanlambrecht/tracker-tracker)
(GPL-3.0) for a homelab deployment. Rebuilt on upstream v2.16.0 in November 2026. Everything the
old fork carried that upstream now covers (TorrentLeech, UNIT3D parsing, Zenith, BTN, IPTorrents,
CVE pins, the Dockerfile `--prod` stage, the release cache scope) was dropped.

## Why this fork exists

1. **Publishing.** Upstream's release workflow needs Docker Hub secrets and pushes to upstream's
   namespace, so it cannot run here. This fork publishes to GHCR only.
2. **HnR alert debounce.** `checkHnrSustained` in `src/lib/tracker-events.ts`. An HnR rise must hold
   for `thresholds.hnrSustainedPolls` polls (default 6, max 12) and then fires once. TorrentLeech
   reports a live "not currently satisfying" count that blips 0, 1, 0, and upstream alerts on every
   blip. Needs `HNR_HISTORY_POLLS` snapshots in `pollTracker`.
3. **Pause policy.** `src/lib/poll-failure-policy.ts`. Only credential failures set `pausedAt`.
   Every other failure keeps counting but retries with backoff of 5m, 10m, 20m, 40m, then 60m,
   keyed off `lastErrorAt` in `pollAllTrackers`. Rate-limit and ban errors go straight to 60m.
   A failure that is not a credential failure still pauses at 24 failures in a row (about a day
   of hourly retries), so an unknown rejection cannot resend a key forever. The unreachable and
   gateway auto-retry still applies to that pause. A tracker redirect ("Tracker redirected the
   request", what a revoked key often gets) counts as a credential failure.
   Upstream pauses after 4 failures of any kind, and a short outage left all trackers paused
   until someone clicked Resume. Upstream's own retry for already-paused unreachable trackers is
   left in place.
4. **TBDev adapter + DocsPedia.** Cookie-scraping adapter for TBDev sites. The stored credential for
   existing DocsPedia rows is `{"cookie": "...", "userId": "..."}` and must keep parsing. The
   cookie form writes `{"cookies", "userAgent"}`, which the adapter also accepts.
5. **Simurg.** Registry entry on the gazelle platform.

Things 2 to 5 are candidates for upstream PRs.

## Branches

| Branch | Role |
|---|---|
| `main` | Deploy branch. Pushes to it run `release.yml`. |
| `rebuild/*`, `feat/*` | Work branches. Merge into `main` only after tests pass. |

`main` is not an upstream mirror. Sync with `git fetch upstream && git merge upstream/main`, then
review `git diff upstream/main -- .github/` and the files listed above.

## Versioning

`release.yml` publishes only when no GitHub Release exists for the `package.json` version, so every
deployable change needs a bump. Versions are `<upstream version>-homelab.N`, for example
`2.16.0-homelab.1`. On an upstream sync, resolve the `package.json` conflict to the new upstream
version with `-homelab.1`.

## Workflow edits

`.github/workflows/release.yml` and `dev-image.yml` are modified. Upstream's version cannot publish
from a fork:

| Change | Why |
|---|---|
| No Docker Hub login, `DOCKERHUB_IMAGE` tag, or "Sync README to Docker Hub" step | No `DOCKERHUB_*` secrets here, and the target is upstream's namespace. The login step fails on empty credentials before the build runs. |
| `linux/amd64` only | The only deploy target is x86_64. Add the arm64 matrix entry back if that changes. |
| Trivy `exit-code: "0"`, SARIF upload `if: always()` | The image is pushed before the scan, so a failing scan blocked nothing but the SARIF upload and the GitHub Release. |

`dev-image.yml` stays `workflow_dispatch` only and has the same Docker Hub and arm64 removals.
The version gate and the cache scopes are upstream's.

## Gotchas

- GitHub disables workflows on forks by default. Enable them once from the Actions tab. There is no
  REST endpoint for this.
- The Scan Dependencies job needs the Dependency Graph, which is off on forks. Enable it under
  Settings, Code security, or ignore the failure.
- A merge from upstream runs upstream's workflow code with this repo's `contents: write` and
  `packages: write` token. Read the `.github/` diff first.

## Upgrading from 2.8.x

`drizzle-kit push --force` still prompts when a table both drops and adds columns. Without a TTY
it fails, and the server then starts on the old schema. Jumping from 2.8.9 hits this on
`app_settings.encrypted_ptpimg_api_key`. `scripts/pre-schema-sync.cjs` runs before the push and drops
retired columns (`DROP COLUMN IF EXISTS`, so it is a no-op once done). Add to its list if a later
upstream release drops a column in a table that also gains one.

## Dropped on purpose

The graphite UI redesign (old commits `d0358e62`, `7f6099b2`, `54c0d70e`) was not carried over. It
touched about ten components and the chart theme, and upstream kept its own look. The commits remain
in the old `main` history if it is ever wanted again.
