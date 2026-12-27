// The steps of a release that every zeabur-oss repository does the same way, on crane, helm,
// cosign and gh, which the caller's dev shell provides. cli.ts is the zeabur-oss-release command
// that each repository's release.yml runs. Each function throws Failure when the release must stop.
//
// publish writes <out>/digests.txt and <out>/subjects.json. digests.txt has one line per image,
// index or chart: its kind (`<label> <os>/<arch>`, `<label> index` or `chart`; an empty label is
// left out), two spaces and the reference by digest. subjects.json is what the workflow attests.
// verify* read the signer from RELEASE_SOURCE_REPOSITORY and RELEASE_SOURCE_REF.
import { $ } from "bun";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
} from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class Failure extends Error {}

function fail(message: string): never {
  throw new Failure(message);
}

// Sigstore's default signing config still logs to Rekor v1. This one, from Sigstore's TUF
// repository, logs to Rekor v2 and adds a timestamp from Sigstore's TSA. cosign 3.0.5 and later
// verify both.
let config: Promise<string> | undefined;
function signingConfig(): Promise<string> {
  config ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), "release-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "signing-config.json");
    await $`cosign signing-config create --with-default-rekor-v2 --out ${file}`.quiet();
    return file;
  })();
  return config;
}

// A reference by digest: ghcr.io/zeabur-oss/builder@sha256:...
export class Ref {
  constructor(
    readonly repo: string,
    readonly digest: string,
  ) {}

  static parse(text: string): Ref {
    const m = /^([^\s@]+)@(sha256:[0-9a-f]{64})$/.exec(text);
    if (!m) fail(`${text} is not a reference by digest`);
    return new Ref(m[1], m[2]);
  }

  at(digest: string): Ref {
    return new Ref(this.repo, digest);
  }

  toString(): string {
    return `${this.repo}@${this.digest}`;
  }
}

export function kind(label: string, what: string): string {
  return label ? `${label} ${what}` : what;
}

export function parseDigests(text: string): { kind: string; ref: Ref }[] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const at = line.lastIndexOf(" ");
      return {
        kind: line.slice(0, at).trim(),
        ref: Ref.parse(line.slice(at + 1)),
      };
    });
}

// The one reference digests.txt records for a kind.
export function recorded(
  entries: { kind: string; ref: Ref }[],
  what: string,
): Ref {
  const found = entries.filter((e) => e.kind === what);
  if (found.length !== 1)
    fail(`digests.txt has ${found.length} entries for ${what}, not one`);
  return found[0].ref;
}

// The lines under `## X.Y.Z (date)`, as they are. CHANGELOG.md keeps each paragraph and list item
// on one line, since a release body shows every line break.
export function section(changelog: string, version: string): string {
  const plain = version.replace(/^v/, "");
  const text = `\n${changelog}\n`;
  const heading = text.indexOf(`\n## ${plain} (`);
  if (heading < 0) fail(`CHANGELOG.md has no section for ${plain}`);
  const start = text.indexOf("\n", heading + 1);
  const end = text.indexOf("\n## ", start);
  const body = text.slice(start, end < 0 ? undefined : end).trim();
  if (!body) fail(`CHANGELOG.md's section for ${plain} is empty`);
  return body;
}

// The entries of a digests.txt file.
export async function readDigests(
  file: string,
): Promise<{ kind: string; ref: Ref }[]> {
  return parseDigests(await Bun.file(file).text());
}

async function registryDigest(name: string): Promise<string | undefined> {
  const { exitCode, stdout, stderr } = await $`crane digest --full-ref ${name}`
    .nothrow()
    .quiet();
  if (exitCode === 0) return Ref.parse(stdout.toString().trim()).digest;
  // crane retries HEAD with GET. Only the final registry error can prove absence.
  const last = stderr.toString().trim().split("\n").at(-1) ?? "";
  if (/^Error: GET \S+: (MANIFEST_UNKNOWN|NAME_UNKNOWN): /.test(last))
    return undefined;
  fail(`cannot check ${name}: ${stderr}`);
}

function matches(name: string, expected: string, found: string | undefined) {
  if (found === undefined) return false;
  if (expected !== found) fail(`${name}: expected ${expected}, found ${found}`);
  return true;
}

// The platform of a `docker image save` archive, from its image config.
async function platform(tar: string): Promise<string> {
  const manifest = await $`tar -xOf ${tar} manifest.json`.json();
  if (manifest.length !== 1)
    fail(`${tar} holds ${manifest.length} images, not one`);
  const config = await $`tar -xOf ${tar} ${manifest[0].Config}`.json();
  return `${config.os}/${config.architecture}`;
}

// The chart layer of the chart in the registry is the packaged file.
async function chartIs(ref: Ref, chart: string) {
  const manifest = await $`crane manifest ${ref}`.json();
  const layers = manifest.layers.filter(
    (l: { mediaType: string }) =>
      l.mediaType === "application/vnd.cncf.helm.chart.content.v1.tar+gzip",
  );
  if (
    layers.length !== 1 ||
    layers[0].digest !== `sha256:${await sha256(chart)}`
  )
    fail(`${ref} is not ${chart}`);
}

// A directory of this run's own, removed when the process ends, with an empty registry login.
// Helm reads the same file as crane.
export async function scratch(): Promise<{
  dir: string;
  env: Record<string, string>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "release-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const docker = join(dir, "docker");
  await mkdir(docker);
  return {
    dir,
    env: {
      DOCKER_CONFIG: docker,
      HELM_REGISTRY_CONFIG: join(docker, "config.json"),
    },
  };
}

// The SHA-256 of a file, in hex, as sha256sum prints it.
export async function sha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

// Sets the empty `digest: ""` under the key path of a Helm values file ("proxy", "image") to
// digest. A text edit, so the comments and blank lines stay; the result is parsed to check it.
export function pinDigest(
  values: string,
  path: string[],
  digest: string,
): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest))
    fail(`${digest} is not a sha256 digest`);
  const where = [...path, "digest"].join(".");
  const lines = values.split("\n");
  // Each key is a direct child of the one before: inside its block, at its children's indentation.
  let line = -1;
  let parent = -1;
  for (const key of [...path, "digest"]) {
    let found = -1;
    let child = -1;
    for (let i = line + 1; i < lines.length; i++) {
      const indent = lines[i].search(/\S/);
      if (indent < 0 || lines[i].trimStart().startsWith("#")) continue;
      if (indent <= parent) break;
      if (child < 0) child = indent;
      if (indent === child && lines[i].slice(indent).startsWith(`${key}:`)) {
        found = i;
        parent = indent;
        break;
      }
    }
    if (found < 0) fail(`values.yaml has no ${where}`);
    line = found;
  }
  const m = /^(\s*digest: )""\s*$/.exec(lines[line]);
  if (m) lines[line] = `${m[1]}"${digest}"`;
  else if (lines[line].trim() !== `digest: "${digest}"`)
    fail(`${where} in values.yaml is not empty: ${lines[line].trim()}`);
  const pinned = lines.join("\n");
  let node: any = Bun.YAML.parse(pinned);
  for (const key of path) node = node?.[key];
  if (node?.digest !== digest) fail(`could not pin ${where} in values.yaml`);
  return pinned;
}

// The signer is the release workflow of the repository (.github/workflows/release.yml) at the tag.
// RELEASE_SOURCE_REPOSITORY and RELEASE_SOURCE_REF name the repository and the tag.
// If the workflow file has another name, set RELEASE_WORKFLOW.
// If a shared workflow signs, set RELEASE_CERT_IDENTITY_REGEXP and RELEASE_SIGNER_WORKFLOW.
function signer() {
  const env = (name: string) => process.env[name] || fail(`${name} is not set`);
  const repository = env("RELEASE_SOURCE_REPOSITORY");
  const ref = env("RELEASE_SOURCE_REF");
  const shared = process.env.RELEASE_SIGNER_WORKFLOW;
  const path = `.github/workflows/${process.env.RELEASE_WORKFLOW || "release.yml"}`;
  const identity = shared
    ? [
        "--certificate-identity-regexp",
        env("RELEASE_CERT_IDENTITY_REGEXP"),
        "--certificate-github-workflow-repository",
        repository,
        "--certificate-github-workflow-ref",
        ref,
      ]
    : [
        "--certificate-identity",
        `https://github.com/${repository}/${path}@${ref}`,
      ];
  return {
    cosign: [
      "--certificate-oidc-issuer",
      "https://token.actions.githubusercontent.com",
      ...identity,
    ],
    gh: [
      "--repo",
      repository,
      "--signer-workflow",
      shared ?? `${repository}/${path}`,
      "--source-ref",
      ref,
    ],
  };
}

export type Image = {
  label: string;
  tagged: string;
  archives: Record<string, string>;
};
export type Chart = { ociRepo: string; chart: string };
type Artifact = { kind: string; name: string; ref: Ref; source: Ref };

// Let crane and Helm build the exact manifests without writing to the destination.
async function locally<T>(run: (host: string, dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "release-"));
  const registry = Bun.spawn(
    ["crane", "registry", "serve", "--address", "127.0.0.1:0", "--disk", dir],
    { stderr: "pipe" },
  );
  try {
    const log = registry.stderr.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const { value, done } = await log.read();
      if (done) fail(`cannot start local registry: ${line}`);
      line += new TextDecoder().decode(value);
    }
    log.releaseLock();
    void registry.stderr.pipeTo(new WritableStream());
    const port = /serving on port (\d+)/.exec(line)?.[1];
    if (!port) fail(`cannot read local registry port: ${line}`);
    return await run(`localhost:${port}`, dir);
  } finally {
    registry.kill();
    await registry.exited;
    await rm(dir, { recursive: true, force: true });
  }
}

async function prepareImage(
  host: string,
  { label, tagged, archives }: Image,
): Promise<Artifact[]> {
  const repo = /^([^@\s]+):([\w.-]+)$/.exec(tagged)?.[1];
  if (!repo || !Object.keys(archives).length) fail(`invalid image: ${tagged}`);
  const artifacts: Artifact[] = [];
  const manifests: string[] = [];
  for (const [want, tar] of Object.entries(archives)) {
    if ((await platform(tar)) !== want) fail(`${tar} is not a ${want} image`);
    const source = Ref.parse(
      (await $`crane push ${tar} ${host}/image:platform`.text()).trim(),
    );
    const ref = new Ref(repo, source.digest);
    artifacts.push({ kind: kind(label, want), name: String(ref), ref, source });
    manifests.push("--manifest", String(source));
  }
  const source = Ref.parse(
    (
      await $`crane index append --docker-empty-base ${manifests} --tag ${host}/image:index`.text()
    ).trim(),
  );
  artifacts.push({
    kind: kind(label, "index"),
    name: tagged,
    ref: new Ref(repo, source.digest),
    source,
  });
  return artifacts;
}

// Pin values.yaml before packaging the chart.
export async function imageIndex(image: Image): Promise<Ref> {
  return locally(async (host) => {
    const artifacts = await prepareImage(host, image);
    return recorded(artifacts, kind(image.label, "index"));
  });
}

async function prepareChart(
  host: string,
  dir: string,
  { ociRepo, chart }: Chart,
): Promise<Artifact> {
  const meta = Bun.YAML.parse(await $`helm show chart ${chart}`.text()) as {
    name: string;
    version: string;
  };
  const repo = `${ociRepo.replace(/^oci:\/\//, "")}/${meta.name}`;
  const version = meta.version.replace("+", "_");
  // Helm uses the file mtime and local time zone for the OCI creation annotation.
  const file = join(dir, "chart.tgz");
  await copyFile(chart, file);
  const epoch = new Date("1980-01-01T00:00:00Z");
  await utimes(file, epoch, epoch);
  if (await Bun.file(chart + ".prov").exists())
    await copyFile(chart + ".prov", file + ".prov");
  await $`helm push ${file} oci://${host}/charts --plain-http`
    .env({ ...process.env, TZ: "UTC" })
    .quiet();
  const local = `${host}/charts/${meta.name}`;
  const source = Ref.parse(
    (await $`crane digest --full-ref ${local}:${version}`.text()).trim(),
  );
  await chartIs(source, chart);
  return {
    kind: "chart",
    name: `${repo}:${version}`,
    ref: new Ref(repo, source.digest),
    source,
  };
}

async function signed(ref: Ref) {
  const result = await $`cosign verify ${signer().cosign} ${ref}`
    .quiet()
    .nothrow();
  if (result.exitCode === 0) return true;
  if (/no (matching )?signatures found/i.test(result.stderr.toString()))
    return false;
  fail(`cannot verify ${ref}: ${result.stderr}`);
}

async function release(
  out: string,
  inputs: (Image | Chart)[],
  entries: Map<string, Ref>,
) {
  if (!inputs.length) fail("no release artifacts");
  return locally(async (host, dir) => {
    const artifacts: Artifact[] = [];
    for (const input of inputs) {
      if ("tagged" in input)
        artifacts.push(...(await prepareImage(host, input)));
      else artifacts.push(await prepareChart(host, dir, input));
    }
    const missing = new Set<string>();
    const unsigned = new Set<string>();
    const names = new Set<string>();
    const kinds = new Set<string>();
    for (const { kind, name, ref } of artifacts) {
      if (names.has(name) || kinds.has(kind))
        fail(`duplicate release artifact: ${kind} ${name}`);
      names.add(name);
      kinds.add(kind);
      if (!matches(name, ref.digest, await registryDigest(name)))
        missing.add(name);
    }
    for (const { name, ref } of artifacts) {
      // A tag can be missing while its signed digest exists.
      const digest = String(ref);
      const present =
        !missing.has(name) ||
        (name !== digest &&
          matches(digest, ref.digest, await registryDigest(digest)));
      if (!present || !(await signed(ref))) unsigned.add(name);
    }

    for (const { kind, name, ref, source } of artifacts) {
      if (missing.has(name)) {
        await $`crane copy --no-clobber ${source} ${name}`.quiet();
        if (!matches(name, ref.digest, await registryDigest(name)))
          fail(`${name} missing after copy`);
      }
      if (unsigned.has(name))
        await $`cosign sign --yes --signing-config ${await signingConfig()} ${ref}`;
      entries.set(kind, ref);
    }
    await mkdir(out, { recursive: true });
    const lines = Array.from(entries, ([what, ref]) => `${what}  ${ref}\n`);
    const subjects = Array.from(entries.values(), (ref) => ({
      name: ref.repo,
      digest: ref.digest,
    }));
    await Bun.write(join(out, "digests.txt"), lines.join(""));
    await Bun.write(
      join(out, "subjects.json"),
      JSON.stringify(subjects) + "\n",
    );
    return artifacts.map(({ kind, ref }) => ({ kind, ref }));
  });
}

export function publish(out: string, inputs: (Image | Chart)[]) {
  return release(out, inputs, new Map());
}

// Single pushes share an output directory. Replace each kind on retry.
async function pushOne(out: string, input: Image | Chart, what: string) {
  const file = join(out, "digests.txt");
  const previous = (await Bun.file(file).exists())
    ? await readDigests(file)
    : [];
  const entries = new Map(previous.map((e) => [e.kind, e.ref]));
  return recorded(await release(out, [input], entries), what);
}

export function pushImage(
  out: string,
  label: string,
  tagged: string,
  archives: Record<string, string>,
) {
  return pushOne(out, { label, tagged, archives }, kind(label, "index"));
}

export function pushChart(out: string, ociRepo: string, chart: string) {
  return pushOne(out, { ociRepo, chart }, "chart");
}

export async function checksums(dir: string) {
  await rm(join(dir, "SHA256SUMS"), { force: true });
  await rm(join(dir, "SHA256SUMS.sigstore.json"), { force: true });
  const files = (await readdir(dir)).sort();
  const sums = await $`sha256sum -- ${files}`.cwd(dir).text();
  await Bun.write(join(dir, "SHA256SUMS"), sums);
  await $`cosign sign-blob --yes --signing-config ${await signingConfig()} --bundle ${join(dir, "SHA256SUMS.sigstore.json")} ${join(dir, "SHA256SUMS")}`;
}

// The release body: the version's section, then a link to the documentation.
export async function notes(
  changelog: string,
  version: string,
  docs?: string,
): Promise<string> {
  let text = section(await Bun.file(changelog).text(), version) + "\n";
  if (docs)
    text += `\nInstall, upgrade and verify: [${docs.replace(/^https:\/\//, "").replace(/\/$/, "")}](${docs})\n`;
  return text;
}

// vX.Y.Z or vX.Y.Z-<pre-release>: SemVer without build metadata, since an image tag cannot hold
// its +.
const ident = String.raw`(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const releaseTag = new RegExp(
  String.raw`^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-${ident}(\.${ident})*)?$`,
);

// Fails unless the tag can be released: a release tag, `v` and each version the manifests give,
// with a CHANGELOG.md section, and, unless it is a rehearsal, HEAD on origin/main.
export async function checkTag(
  tag: string,
  changelog: string,
  versions: string[],
  rehearsal: boolean,
) {
  if (!releaseTag.test(tag))
    fail(`${tag} is not v and SemVer without build metadata`);
  for (const version of versions)
    if (tag !== `v${version}`) fail(`${tag} is not v${version}`);
  section(await Bun.file(changelog).text(), tag);
  if (rehearsal) return;
  const onMain = await $`git merge-base --is-ancestor HEAD origin/main`
    .nothrow()
    .quiet();
  // 1 is the answer no; anything else is git's error.
  if (onMain.exitCode === 1) fail(`${tag} is not on main`);
  if (onMain.exitCode !== 0)
    fail(`cannot check that ${tag} is on main: ${onMain.stderr}`);
}

// The ids of the tag's draft releases; fails if its release is published.
export async function unpublished(tag: string): Promise<string[]> {
  const releases = (
    await $`gh api --paginate repos/{owner}/{repo}/releases --jq ${`.[] | select(.tag_name == "${tag}") | "\\(.id) \\(.draft)"`}`.text()
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));
  if (releases.some(([, isDraft]) => isDraft !== "true"))
    fail(`release ${tag} is already published`);
  return releases.map(([id]) => id);
}

// Creates the draft release of a tag with its title, notes and every file in <dir> in one
// `gh release create`, so no draft exists before its files. A maintainer can publish a draft at
// any time, and a published release takes no more files. A draft that an earlier run left is
// deleted first; a published release stops the run. GitHub never marks a pre-release latest.
export async function draft(
  changelog: string,
  tag: string,
  dir: string,
  name: string,
  docs?: string,
) {
  const body = await notes(changelog, tag, docs);
  const files = (await readdir(dir)).sort().map((f) => join(dir, f));
  if (files.length === 0) fail(`${dir} has no files for the release`);
  for (const id of await unpublished(tag))
    await $`gh api -X DELETE repos/{owner}/{repo}/releases/${id}`;
  const prerelease = tag.includes("-") ? ["--prerelease"] : [];
  await $`gh release create ${tag} --verify-tag --draft ${prerelease} --title ${`${name} ${tag}`} --notes ${body} ${files}`;
}

// The files of a sha256sum list and their SHA-256s. Each line is `<sha256>  <name>`.
export function sums(list: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const line of list.split("\n").filter(Boolean)) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m)
      fail(`a checksum list has a line that is not <sha256>  <file>: ${line}`);
    if (files.has(m[2])) fail(`a checksum list has ${m[2]} twice`);
    files.set(m[2], m[1]);
  }
  return files;
}

export async function verifyAssets(dir: string) {
  const id = signer();
  await $`cosign verify-blob ${id.cosign} --bundle ${join(dir, "SHA256SUMS.sigstore.json")} ${join(dir, "SHA256SUMS")}`;
  // SHA256SUMS lists every other asset, and nothing else.
  const listed = [
    ...sums(await Bun.file(join(dir, "SHA256SUMS")).text()).keys(),
  ].sort();
  const assets = (await readdir(dir))
    .filter((f) => f !== "SHA256SUMS" && f !== "SHA256SUMS.sigstore.json")
    .sort();
  const names = (files: string[]) =>
    files.map((f) => JSON.stringify(f)).join(", ");
  if (names(listed) !== names(assets))
    fail(`SHA256SUMS lists ${names(listed)}, not the assets ${names(assets)}`);
  await $`sha256sum --check --strict SHA256SUMS`.cwd(dir);
  for (const asset of assets)
    await $`gh attestation verify ${join(dir, asset)} ${id.gh}`;
}

// Returns the verified index.
export async function verifyImage(
  digestsFile: string,
  label: string,
  platforms: string[],
): Promise<Ref> {
  const id = signer();
  const entries = await readDigests(digestsFile);
  const index = recorded(entries, kind(label, "index"));
  // The index holds exactly the recorded platform images, each signed.
  const want = platforms.map((p) => {
    const ref = recorded(entries, kind(label, p));
    if (ref.repo !== index.repo) fail(`${ref} is not in ${index.repo}`);
    return `${p} ${ref.digest}`;
  });
  const manifest = await $`crane manifest ${index}`.json();
  const got = manifest.manifests.map(
    (m: { platform: { os: string; architecture: string }; digest: string }) =>
      `${m.platform.os}/${m.platform.architecture} ${m.digest}`,
  );
  if (got.sort().join(", ") !== want.sort().join(", "))
    fail(`the index ${index} holds ${got.join(", ")}, not ${want.join(", ")}`);
  for (const ref of [index, ...want.map((w) => index.at(w.split(" ")[1]))]) {
    await $`cosign verify ${id.cosign} ${ref}`.quiet();
    await $`gh attestation verify oci://${ref} ${id.gh}`;
  }
  console.error(`verified ${index}`);
  return index;
}

// Fails unless the chart's values pin the image at `key` (a path such as "image") to the index.
export async function chartPins(chart: string, key: string, index: Ref) {
  let node: any = Bun.YAML.parse(await $`helm show values ${chart}`.text());
  for (const part of key.split(".")) node = node?.[part];
  const pinned = `${node?.repository}@${node?.digest}`;
  if (pinned !== String(index))
    fail(`the chart's ${key} is ${pinned}, not ${index}`);
}

// Returns the verified chart.
export async function verifyChart(
  digestsFile: string,
  chart: string,
): Promise<Ref> {
  const id = signer();
  const ref = recorded(await readDigests(digestsFile), "chart");
  await chartIs(ref, chart);
  await $`cosign verify ${id.cosign} ${ref}`.quiet();
  await $`gh attestation verify oci://${ref} ${id.gh}`;
  console.error(`verified ${ref}`);
  return ref;
}
