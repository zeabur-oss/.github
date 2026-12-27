# zeabur-oss-release

The steps of a release that every zeabur-oss repository does the same way: push images and charts
by digest, sign, write and sign `SHA256SUMS`, copy a `CHANGELOG.md` section into the release notes,
and verify a release as a user would. It is one TypeScript file run by Bun, and each step is a
call to crane, helm, cosign or gh. A repository's own `release.yml` runs them as
`bun x zeabur-oss-release <command>` and keeps what is its own: what to build, how to smoke it,
which assets exist.

## After an interruption

Rerun the failed publish job for the same tag with the original tested image archives and packaged
chart. Keep the same platform order and tool versions. The job checks every digest first, copies
only missing content, repairs missing signatures and lists every subject for the attestation job.
If a read fails or the expected and found digests differ, check access and the original inputs
before retrying. Never delete or replace a published tag.

## Getting it

A git dependency in the caller's `package.json`, pinned by its `bun.lock`. crane, cosign, gh and
helm come from the caller's dev shell.

```json
{
  "private": true,
  "dependencies": {
    "@zeabur-oss/release": "github:zeabur-oss/.github#<commit>"
  }
}
```

```ts
import {
  imageIndex,
  pinDigest,
  publish,
  verifyChart,
  verifyImage,
} from "@zeabur-oss/release";

const builder = {
  label: "builder",
  tagged: "ghcr.io/zeabur-oss/builder:0.1.1",
  archives: {
    "linux/amd64": "candidate-linux-amd64/builder.tar",
    "linux/arm64": "candidate-linux-arm64/builder.tar",
  },
};
// In the build job, pin the index before packaging and saving the chart.
const index = await imageIndex(builder);
const values = "deploy/chart/values.yaml";
await Bun.write(
  values,
  pinDigest(await Bun.file(values).text(), ["image"], index.digest),
);

// In the publish job, download the saved inputs and submit them together.
await publish("published", [
  builder,
  {
    ociRepo: "oci://ghcr.io/zeabur-oss/charts",
    chart: "candidate/zeabur-builder-0.1.1.tgz",
  },
]);

// verify: what a user checks, with no registry login
await verifyImage("downloaded/digests.txt", "builder", [
  "linux/amd64",
  "linux/arm64",
]);
await verifyChart(
  "downloaded/digests.txt",
  "downloaded/zeabur-builder-0.1.1.tgz",
);
```

`scratch()` makes a temporary directory that is removed when the process ends, and returns it with
`DOCKER_CONFIG` and `HELM_REGISTRY_CONFIG` pointing at an empty login inside it, to spread into the
environment of crane and helm.

Set `RELEASE_SOURCE_REPOSITORY` and `RELEASE_SOURCE_REF` for both publish and verify so cosign
can check the workflow identity at the tag. A shared signer also sets
`RELEASE_CERT_IDENTITY_REGEXP` and `RELEASE_SIGNER_WORKFLOW`.

## Command

The release workflow runs these functions as `bun x zeabur-oss-release` (`release/cli.ts`):

```sh
zeabur-oss-release check-tag v0.1.1 --changelog CHANGELOG.md --version 0.1.1 [--rehearsal]
zeabur-oss-release unpublished v0.1.1          # stops if the release of v0.1.1 is published
zeabur-oss-release image-index ghcr.io/zeabur-oss/builder:0.1.1 linux/amd64=builder.tar
zeabur-oss-release publish --out published \
  image builder ghcr.io/zeabur-oss/builder:0.1.1 linux/amd64=builder.tar \
  chart oci://ghcr.io/zeabur-oss/charts candidate/zeabur-builder-0.1.1.tgz
zeabur-oss-release notes CHANGELOG.md v0.1.1 --docs https://oss.zeabur.com/docs/builder/  # the notes
zeabur-oss-release checksums release/assets     # SHA256SUMS of every asset, signed
zeabur-oss-release draft CHANGELOG.md v0.1.1 release/assets --name "Zeabur Builder" \
  --docs https://oss.zeabur.com/docs/builder/   # the draft release, with its title, notes and files
zeabur-oss-release verify-assets downloaded     # the signature, the sums, each attestation
```

`image-index` prints `repo@sha256:…` locally. Pass the digest after `@` to `pin-digest`.
Replace `absent` and separate pushes with one `publish` call. Repeat the `image` group for each
image and use `""` for an empty label. Single `push-image` and `push-chart` calls can check only
their own inputs.

`check-tag` stops unless the tag is `vX.Y.Z` or `vX.Y.Z-<pre-release>` (SemVer without build
metadata, which an image tag cannot hold), equals `v` and each `--version` (the versions the
repository's manifests give), has a `CHANGELOG.md` section, and, unless `--rehearsal`, HEAD is on
`origin/main`.

`draft` creates the draft and uploads every file in one `gh release create`, so no draft exists
before its files: a maintainer can publish a draft at any time, and a published release takes no
more files. It deletes a draft that an earlier run left, and stops if the release is published.

The changeset and release pull request workflows run the rest, from `changes.ts`, in the
repository's root:

```sh
zeabur-oss-release changeset "$BASE" "$HEAD" "feat: a title" [--none]   # change files and title
zeabur-oss-release prepare-release [--version v0.2.0] [--prerelease rc]  # knope; prints the tag
zeabur-oss-release deps-report [<dir>]                                   # Markdown table for the PR
zeabur-oss-release deps-current [<dir>]                                  # every zeabur-oss pin is the latest
```

## What it holds to

- **A digest names everything; the version tag comes last.** Platform images are pushed by
  digest, with no temporary tag. The index of exactly those digests is pushed last, under
  `X.Y.Z` (the version without `v`, as every image and chart is tagged). If anything fails
  before it, the tag does not exist and the run can be repeated.
- **Check before publishing.** crane and Helm build the manifests in a temporary loopback
  registry. Helm takes the creation annotation from the package mtime, so the staging copy uses
  1980-01-01 UTC. An older chart with a different timestamp will conflict even if the package
  matches. Only an unknown manifest or repository permits a copy. Serialize publishers for each
  tag.
- **The registry holds what was tested.** `push-chart` checks that the chart the registry
  serves is the packaged file; `verify-image` checks that the index lists exactly the recorded
  platform images.
- **One signer identity.** Signatures name the released repository's own `release.yml`, run at
  its tag.
- **Signatures go to Rekor v2.** Every `cosign sign` and `sign-blob` uses the signing config
  that `cosign signing-config create --with-default-rekor-v2` takes from Sigstore's TUF
  repository: the current Rekor v2 log and Sigstore's timestamp authority. cosign 3.0.5 and later
  verify these bundles and the earlier Rekor v1 ones alike. GitHub attestations (`actions/attest`)
  still log to Rekor v1.
- **The notes are the changelog section, as written.** `CHANGELOG.md` uses the headings knope
  writes (`## 0.1.1 (2026-10-28)`) and keeps each paragraph and list item on one line, since a
  release body shows every line break. A pre-release has its own section. The body ends with one
  link to the product's documentation, which covers installing, upgrading and verifying.
- **Untagged versions are part of a release.** The platform images an index lists, and the
  signatures cosign stores beside them, are untagged in GHCR. Never delete untagged versions
  of a release package.

## digests.txt

One line per image or chart: a kind, two spaces, `repository@sha256:...`. The kind is an optional
label (the image's name, when a release has several), then the platform, `index` or `chart`:

```text
builder linux/amd64  ghcr.io/zeabur-oss/builder@sha256:...
builder index  ghcr.io/zeabur-oss/builder@sha256:...
chart  ghcr.io/zeabur-oss/charts/zeabur-builder@sha256:...
```

## Tests

`bun test release/` in the dev shell runs against `crane registry serve` with Docker-save archives
and a Helm chart. Only the Docker smoke test needs Docker. Stand-ins log cosign and gh calls.
