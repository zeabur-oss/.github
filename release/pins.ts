// The deps-current check of the Release pull request workflow: every pin of another zeabur-oss
// release in the repository's files is the latest release of that project. The pins are found by
// reading the files, so there is no list to keep up to date.
import { $ } from "bun";
import { basename } from "node:path";
import { Failure } from "./index";

function fail(message: string): never {
  throw new Failure(message);
}

// A pin of one dependency in one file. `dep` is `zeabur-oss/<repo>` or an npm package name.
export type Pin = { dep: string; version: string; file: string };

// A release tag or version that SemVer orders: v0.3.5, 0.3.5, 1.0.0-rc.1.
const semver = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

const repoPattern = String.raw`zeabur-oss/([A-Za-z0-9_-][A-Za-z0-9_.-]*)`;

// zeabur-oss/.github is not a pin: its references are commit SHAs, which the Update workflow moves.
function githubPin(repo: string, tag: string, file: string): Pin[] {
  return repo !== ".github" && semver.test(tag)
    ? [{ dep: `zeabur-oss/${repo}`, version: tag, file }]
    : [];
}

// The `git` dependencies on github.com/zeabur-oss/<repo> that have a `tag`, in any table.
export function cargoPins(text: string, file: string): Pin[] {
  const pins: Pin[] = [];
  const walk = (node: unknown) => {
    if (typeof node !== "object" || node === null) return;
    const table = node as Record<string, unknown>;
    const git = table.git;
    const m =
      typeof git === "string" &&
      /^https:\/\/github\.com\/zeabur-oss\/([^/]+?)(?:\.git)?\/?$/.exec(git);
    if (m && typeof table.tag === "string")
      pins.push(...githubPin(m[1], table.tag, file));
    Object.values(table).forEach(walk);
  };
  walk(Bun.TOML.parse(text));
  return pins;
}

// `github:zeabur-oss/<repo>/<tag>` inputs and `github.com/zeabur-oss/<repo>/releases/download/<tag>/`
// URLs. A branch or a commit after the repository is not a release.
export function flakePins(text: string, file: string): Pin[] {
  const input = new RegExp(`github:${repoPattern}/([^\\s"'?#/]+)`, "g");
  const asset = new RegExp(
    `github\\.com/${repoPattern}/releases/download/([^\\s"'/]+)/`,
    "g",
  );
  return [input, asset].flatMap((re) =>
    [...text.matchAll(re)].flatMap((m) => githubPin(m[1], m[2], file)),
  );
}

// xtask/pins/zeabur-<repo> holds a release tag of zeabur-oss/<repo>.
export function xtaskPin(text: string, file: string): Pin[] {
  const repo = /^zeabur-(.+)$/.exec(basename(file))?.[1];
  if (!repo) return [];
  const tag = text.trim();
  if (!semver.test(tag))
    fail(`${file} holds "${tag}", which is not a release tag such as v1.2.3`);
  return githubPin(repo, tag, file);
}

const dependencyFields = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

// `@zeabur-oss/*` packages at a version, in the dependency fields and in bun's `catalog` and
// `catalogs`, at the top level or under `workspaces`. A `catalog:` or `workspace:` reference, a
// link and a git dependency name no version.
export function npmPins(text: string, file: string): Pin[] {
  const pins: Pin[] = [];
  const fromMap = (map: unknown) => {
    if (typeof map !== "object" || map === null) return;
    for (const [name, spec] of Object.entries(map)) {
      const version =
        typeof spec === "string" && /^[\^~]?(\S+)$/.exec(spec)?.[1];
      if (name.startsWith("@zeabur-oss/") && version && semver.test(version))
        pins.push({ dep: name, version, file });
    }
  };
  const fromCatalogs = (scope: Record<string, unknown>) => {
    fromMap(scope.catalog);
    Object.values((scope.catalogs as object | undefined) ?? {}).forEach(
      fromMap,
    );
  };
  const manifest = JSON.parse(text) as Record<string, unknown>;
  dependencyFields.forEach((field) => fromMap(manifest[field]));
  fromCatalogs(manifest);
  const workspaces = manifest.workspaces;
  if (typeof workspaces === "object" && workspaces !== null)
    fromCatalogs(workspaces as Record<string, unknown>);
  return pins;
}

// The pins in the tracked files, by file name: Cargo.toml, flake.nix and package.json anywhere,
// and the files of xtask/pins/ at the root.
export function findPins(files: Map<string, string>): Pin[] {
  return [...files].flatMap(([file, text]) => {
    const name = basename(file);
    try {
      if (name === "Cargo.toml") return cargoPins(text, file);
      if (name === "flake.nix") return flakePins(text, file);
      if (name === "package.json") return npmPins(text, file);
    } catch (e) {
      if (e instanceof Failure) throw e;
      fail(`${file} cannot be read: ${e instanceof Error ? e.message : e}`);
    }
    if (file.startsWith("xtask/pins/")) return xtaskPin(text, file);
    return [];
  });
}

async function trackedFiles(root: string): Promise<Map<string, string>> {
  const names = (await $`git -C ${root} ls-files -z`.text())
    .split("\0")
    .filter(
      (f) =>
        ["Cargo.toml", "flake.nix", "package.json"].includes(basename(f)) ||
        /^xtask\/pins\/[^/]+$/.test(f),
    );
  return new Map(
    await Promise.all(
      names.map(
        async (f) => [f, await Bun.file(`${root}/${f}`).text()] as const,
      ),
    ),
  );
}

// The newest published release that is neither a draft nor a pre-release, by SemVer.
export async function latestRelease(repo: string): Promise<string> {
  const tags = (
    await $`gh api --paginate repos/zeabur-oss/${repo}/releases --jq ${".[] | select(.draft == false and .prerelease == false) | .tag_name"}`.text()
  )
    .split("\n")
    .filter((t) => semver.test(t));
  if (tags.length === 0) fail(`zeabur-oss/${repo} has no published release`);
  return tags.reduce((a, b) =>
    Bun.semver.order(a.replace(/^v/, ""), b.replace(/^v/, "")) < 0 ? b : a,
  );
}

// The `latest` dist-tag of an npm package.
export async function latestPackage(name: string): Promise<string> {
  const res = await fetch(`https://registry.npmjs.org/${name}/latest`);
  if (!res.ok) fail(`npm answered ${res.status} for ${name}`);
  const { version } = (await res.json()) as { version?: string };
  if (!version || !semver.test(version))
    fail(`npm has no latest version of ${name}`);
  return version;
}

export type Latest = (dep: string) => Promise<string>;

// Latest versions: a GitHub release for `zeabur-oss/<repo>`, the `latest` dist-tag otherwise.
export const latestOf: Latest = (dep) =>
  dep.startsWith("zeabur-oss/")
    ? latestRelease(dep.slice("zeabur-oss/".length))
    : latestPackage(dep);

const plain = (version: string) => version.replace(/^v/, "");

async function versions(root: string, latest: Latest) {
  const pins = findPins(await trackedFiles(root));
  const deps = [...new Set(pins.map((p) => p.dep))];
  const newest = new Map(
    await Promise.all(
      deps.map(async (dep) => {
        try {
          return [dep, await latest(dep)] as const;
        } catch (e) {
          if (e instanceof Failure) fail(`${dep}: ${e.message}`);
          throw e;
        }
      }),
    ),
  );
  return { pins, newest };
}

export async function depsReport(root = ".", latest: Latest = latestOf) {
  const { pins, newest } = await versions(root, latest);
  if (!pins.length) return "No versioned Zeabur OSS dependencies.";
  const rows = pins.map(({ dep, version, file }) => {
    const target = newest.get(dep)!;
    const status =
      Bun.semver.order(plain(version), plain(target)) < 0
        ? "Update required"
        : "Ready";
    return [dep, version, target, file, status]
      .map((value) => value.replaceAll("|", "\\|").replaceAll("\n", " "))
      .join(" | ");
  });
  return [
    "Dependency | Pinned | Latest stable | File | Status",
    "--- | --- | --- | --- | ---",
    ...new Set(rows),
  ].join("\n");
}

// Fails with one message that lists every pin behind its latest release: the dependency, the
// pinned and the latest version, and the files. A lookup that fails fails the check as well.
export async function depsCurrent(root = ".", latest: Latest = latestOf) {
  const { pins, newest } = await versions(root, latest);
  const behind = new Map<string, { pin: Pin; files: Set<string> }>();
  for (const pin of pins) {
    const now = newest.get(pin.dep)!;
    if (Bun.semver.order(plain(pin.version), plain(now)) >= 0) continue;
    const key = `${pin.dep} ${pin.version}`;
    const entry = behind.get(key) ?? { pin, files: new Set<string>() };
    entry.files.add(pin.file);
    behind.set(key, entry);
  }
  if (behind.size === 0) return;
  const lines = [...behind.values()].map(
    ({ pin, files }) =>
      `${pin.dep}: pinned ${pin.version}, latest ${newest.get(pin.dep)}\n${[...files].map((f) => `  ${f}`).join("\n")}`,
  );
  fail(
    `a release ships the latest zeabur-oss releases it pins; move these pins first:\n${lines.join("\n")}`,
  );
}
