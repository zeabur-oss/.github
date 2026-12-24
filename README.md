# zeabur-oss/.github

The shared CI setup, the release and changeset workflows, the Renovate preset and
`@zeabur-oss/release` that every zeabur-oss repository uses. Pin this repository by commit of
`main`; Renovate moves the pins.

## Set up a repository

1. Install zeabur-oss-bot, and make `ZEABUR_OSS_BOT_PRIVATE_KEY` and
   `ZEABUR_OSS_BOT_CLIENT_ID` visible to the repository.
2. Add the label `changelog: none` and a tag ruleset that lets zeabur-oss-bot create `v*` tags
   while nobody may move or delete them.
3. Add the workflows below, `knope.toml` and `scripts/ci/<job>.sh`.
4. Add `@zeabur-oss/release` to `package.json` as
   `github:zeabur-oss/.github#<sha>`, and `renovate.json` with
   `{"extends": ["github>zeabur-oss/.github"]}` plus the repository's `enabledManagers`.
5. Require the checks `ci / ok` and `DCO` (the DCO app) on `main`.

## CI

Each job checks out, runs `actions/ci-setup` and then `nix develop -c scripts/ci/<job>.sh`, so it
runs the same way locally. Each script is bash that starts with `set -euo pipefail` and
`cd "$(dirname "$0")/../.."`.

- `actions/ci-setup` installs Nix. `rust-cache: true` also installs kache; run Cargo as
  `kache cargo -- <command>`. Release jobs pass `nix-cache: false`: the GitHub cache of the Nix
  store is unsigned and runs of main write to it, so a release substitutes only from signed caches.
  Those jobs install Nix with the Determinate installer, every other job with nix-quick-install.
- Short checks share one job, `lint.sh`. It runs jactionlint on the workflows.
- Slow jobs run only in the merge queue, on a schedule, by hand or on a tag (the `if:` below).
- `ok` needs every job and fails when one failed or was cancelled.
- Jobs in the dev shell run on `ubuntu-26.04` (`ubuntu-26.04-arm` for the cluster jobs). Short
  jobs without Nix, such as `ok`, run on `ubuntu-slim`. The organization is on GitHub Free, so a
  repository's jobs share about 20 runners at once.

```yaml
name: CI
on:
  push:
    branches: [main]
  pull_request:
  merge_group:
  schedule:
    - cron: "0 16 * * *"
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: true
jobs:
  lint:
    runs-on: ubuntu-26.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@<sha> # v7.0.1
        with:
          persist-credentials: false
      - uses: zeabur-oss/.github/actions/ci-setup@<sha> # main
        with:
          rust-cache: true
      - run: nix develop -c scripts/ci/lint.sh
  kubernetes:
    if: github.event_name != 'pull_request' && !(github.event_name == 'push' && github.ref_type == 'branch')
    runs-on: ubuntu-26.04-arm
    timeout-minutes: 40
    steps:
      - uses: actions/checkout@<sha> # v7.0.1
        with:
          persist-credentials: false
      - uses: zeabur-oss/.github/actions/ci-setup@<sha> # main
        with:
          rust-cache: true
      - run: nix develop -c scripts/ci/kubernetes.sh
  ok:
    name: ci / ok
    if: always()
    needs: [lint, kubernetes]
    runs-on: ubuntu-slim
    timeout-minutes: 5
    permissions:
      actions: read
    steps:
      - name: Report failed jobs
        uses: zeabur-oss/.github/actions/ci-result@<sha> # main
        with:
          results: ${{ toJSON(needs) }}
```

### Crate levels

A Rust workspace declares its structure in `Cargo.toml`, and its `lint.sh` runs
`bun x zeabur-oss-levels` ([checks/levels.ts](checks/levels.ts)) to check it. Normal and build
dependencies count; dev-dependencies do not, so tests may use test helpers.

```toml
# Every workspace crate; each depends only on workspace crates of a lower level.
[workspace.metadata.levels]
example-model = 0
example = 1

# Optional: crates with no I/O. They depend only on pure workspace crates and, when third-party is
# given, only on those third-party crates.
[workspace.metadata.pure]
crates = ["example-model"]
third-party = ["serde", "thiserror"]

# Optional: only a composer depends on a module crate.
[workspace.metadata.modules]
crates = ["example-modules"]
composers = ["example"]

# Optional: each crate depends only on the workspace crates listed for it.
[workspace.metadata.isolated]
example-proxy = []
```

## Change files

A pull request that users notice adds a change file: `knope document-change` writes it to
`.changeset/`. Every other pull request carries the label `changelog: none`. The Changeset check
fails a pull request that has neither, whatever its title: a `chore` that moves a pin changes what
users run, and the docs site shows the latest release. The release pull request, titled
`chore(release): vX.Y.Z`, needs neither. The Renovate preset labels its pull requests
`changelog: none`; remove the label and add a change file when users notice an update. Until
`CHANGELOG.md` has a release, a `major` change file fails too: nothing is released, so nothing
breaks.

```yaml
name: Changeset
on:
  pull_request:
    types: [opened, edited, synchronize, reopened, labeled, unlabeled]
permissions:
  contents: read
jobs:
  changeset:
    uses: zeabur-oss/.github/.github/workflows/changeset.yml@<sha> # main
```

`knope.toml` needs a `prepare-release` workflow whose `PrepareRelease` step writes `CHANGELOG.md`
and the version to the manifest in `versioned_files`.

## Releasing

1. A push to main with pending change files opens or refreshes
   `release/next`. Edit the source changesets on main. The bot regenerates the branch.
   Dispatch the workflow for a version override or a prerelease label. Further pushes retain
   that choice until the PR closes. Withdrawing the last change closes a managed preview
   unless it has an explicit version. Close any legacy hand-edited release PR before upgrading.
2. Review the changelog and dependency table. To rehearse, run Release with the version.
3. Merge the PR. The bot tags the changelog commit. For GitHub releases the tag workflow
   signs the assets, verifies the draft and calls `publish-release.yml` after every platform
   passes. npm callers publish the tag directly.

A tag is `vX.Y.Z` ([SemVer](https://semver.org/spec/v2.0.0.html)). `vX.Y.Z-rc.N` is a pre-release
and is never marked latest. Before 1.0, a `major` change file makes a minor release and `minor`
makes a patch.

Upgrade the workflows and the release CLI together. In the required lint job, check out
the full history on merge groups and add this step after setting up Nix:

```yaml
- name: Check release dependencies
  if: github.head_ref == 'release/next' || github.event_name == 'merge_group'
  uses: zeabur-oss/.github/actions/release-check@<sha> # main
```

For repositories with a standard `scripts/ci/test.sh`, use `actions/ci-test` after Nix setup.
It keeps the script's exit code and lists the first Rust or Bun failures in the run summary.

The table is a snapshot. CI runs `zeabur-oss-release deps-current` again on the preview
and when a release enters the merge queue. The check reads the repository's tracked files
for pins of other zeabur-oss releases: git dependencies with a `tag` on `github.com/zeabur-oss/<repo>`
in `Cargo.toml`, `github:zeabur-oss/<repo>/<tag>` inputs and `releases/download/<tag>/` URLs in
`flake.nix`, `xtask/pins/zeabur-<repo>` files, and `@zeabur-oss/*` versions in `package.json`
(including bun `catalog` entries). Each must be the newest published release of that repository, or
the `latest` dist-tag of the npm package; if one is behind, the run fails with the dependency, the
pinned and latest versions and the files. There is no exception. Commit SHA pins of
`zeabur-oss/.github` are not checked.

```yaml
name: Release pull request
on:
  workflow_dispatch:
    inputs:
      version:
        description: "Version instead of the one the change files give (v0.2.0); empty for theirs"
        default: ""
      prerelease:
        description: "Pre-release label (rc, beta); empty for a normal release. Not with version"
        default: ""
  push:
    branches: [main]
    paths:
      [
        ".changeset/**",
        CHANGELOG.md,
        .github/workflows/release-pr.yml,
        "**/Cargo.toml",
        "**/package.json",
        "**/flake.nix",
        "xtask/pins/**",
      ]
permissions:
  contents: read
  pull-requests: read
concurrency:
  group: release-pr-${{ github.ref }}
  cancel-in-progress: false
jobs:
  release-pr:
    uses: zeabur-oss/.github/.github/workflows/release-pr.yml@<sha> # main
    with:
      version: ${{ inputs.version }}
      prerelease: ${{ inputs.prerelease }}
    secrets:
      private-key: ${{ secrets.ZEABUR_OSS_BOT_PRIVATE_KEY }}
```

### The Release workflow

Keep signing and attestations in the caller so verifier identities stay unchanged. The
published files come from the verified draft. In the caller's `.github/workflows/release.yml`:

```yaml
publish-release:
  needs: verify
  permissions:
    contents: write
  uses: zeabur-oss/.github/.github/workflows/publish-release.yml@<sha> # main
```

The preceding jobs are:

- `check`: `zeabur-oss-release check-tag`, with each version the repository's manifests give, and
  `--rehearsal` on a manual run.
- `build`, one job for each architecture: build, smoke, and upload the archives.
- `publish`: `zeabur-oss-release unpublished "$VERSION"` stops if the release is published, then
  `push-image` and `push-chart` push the archives that were smoked, by digest, and sign them.
- `attest`: one job per image or chart that `publish` pushed, from its `subjects` output, with
  `actions/attest`. It stays in the repository's `release.yml`: an attestation names the workflow
  that ran it, and the signer must be the repository's own `release.yml`.
- `release`: the job puts the files in `assets/`, then runs `actions/release-draft`, which signs
  `SHA256SUMS`, attests it and creates the draft with its title, notes and files in one step.
- `verify`: `actions/release-verify` checks out, downloads the draft's files to `downloaded/` and
  runs `verify-assets`; the job's own steps then run `verify-image`, `verify-chart` and the rest.

```yaml
release:
  needs: [publish, attest]
  runs-on: ubuntu-26.04
  permissions:
    contents: write
    id-token: write
    attestations: write
  steps:
    # checkout, ci-setup, bun install --frozen-lockfile, the files in assets/
    - uses: zeabur-oss/.github/actions/release-draft@<sha> # main
      with:
        version: ${{ env.VERSION }}
        name: Zeabur Example
        docs: https://oss.zeabur.com/docs/example/
verify:
  needs: release
  runs-on: ubuntu-26.04
  permissions:
    contents: write
    attestations: read
  steps:
    - uses: zeabur-oss/.github/actions/release-verify@<sha> # main
      with:
        version: ${{ env.VERSION }}
```

Every other step is a shell line in the dev shell (`defaults.run.shell: nix develop --command
bash -eo pipefail {0}`) that calls crane, helm, cosign, gh or `bun x zeabur-oss-release`
([release/README.md](release/README.md)). The signer is the repository's own `release.yml`:

```sh
cosign verify <image>@<digest> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/zeabur-oss/<repo>/\.github/workflows/release\.yml@' \
  --certificate-github-workflow-ref refs/tags/<version>
gh attestation verify <file> --repo zeabur-oss/<repo> \
  --signer-workflow zeabur-oss/<repo>/.github/workflows/release.yml
```

If the `verify` job fails because of the check itself, fix the check and run the failed jobs again.

## Renovate

`default.json` checks third-party updates daily from 03:00 to 06:59 Asia/Taipei, and waits seven
days after a release. `@zeabur-oss/*` and `zeabur-oss/*` move at once.

The pins of this repository move to the head of `main` together, in one pull request
`renovate/zeabur-oss.github`: each `uses:`, `@zeabur-oss/release` with `bun.lock`, and the flake
input with `flake.lock`. The flake input must name a commit,
`url = "github:zeabur-oss/.github/<sha>";`, and `enabledManagers` must list `nix`; Renovate does not
move an input without one. A `!` in a linked commit's subject marks a change you must act on.

A repository that pins the
`rancher/k3s` image or `INSTALL_K3S_VERSION` also extends `github>zeabur-oss/.github:k3s` and
enables `custom.regex`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
