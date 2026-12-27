// cosign and gh stand in for the CI identity. Only the Docker smoke test needs a daemon.
import { $ } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  writeFile,
  chmod,
  cp,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Failure,
  Ref,
  checkTag,
  checksums,
  draft,
  imageIndex,
  parseDigests,
  pinDigest,
  publish,
  pushChart,
  pushImage,
  readDigests,
  recorded,
  scratch,
  section,
  sha256,
  sums,
  unpublished,
  verifyAssets,
  verifyChart,
  verifyImage,
} from "./index";

const digest = (c: string) => `sha256:${c.repeat(64)}`;

describe("scratch", () => {
  test("is an empty directory with a registry login of its own", async () => {
    const { dir, env } = await scratch();
    try {
      expect(env.DOCKER_CONFIG).toBe(join(dir, "docker"));
      expect(env.HELM_REGISTRY_CONFIG).toBe(join(dir, "docker", "config.json"));
      expect(await readdir(env.DOCKER_CONFIG)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("is removed when the process ends", async () => {
    const script = `import { scratch } from ${JSON.stringify(join(import.meta.dir, "index"))};
console.log((await scratch()).dir);`;
    const file = join(await mkdtemp(join(tmpdir(), "scratch-test-")), "run.ts");
    await writeFile(file, script);
    try {
      const out = (await $`bun ${file}`.text()).trim();
      expect(existsSync(out)).toBe(false);
    } finally {
      await rm(join(file, ".."), { recursive: true, force: true });
    }
  });
});

describe("section", () => {
  const changelog = [
    "# Changelog",
    "",
    "## 0.2.0-rc.1 (2026-11-01)",
    "",
    "- A release candidate.",
    "",
    "## 0.1.1 (2026-10-20)",
    "",
    "### Fixes",
    "",
    "- One fix.",
    "",
  ].join("\n");

  test("is the lines under the version's heading", () => {
    expect(section(changelog, "v0.1.1")).toBe("### Fixes\n\n- One fix.");
  });

  test("of a pre-release is its own", () => {
    expect(section(changelog, "v0.2.0-rc.1")).toBe("- A release candidate.");
  });

  test("is refused when missing or empty", () => {
    expect(() => section(changelog, "v0.2.0")).toThrow(Failure);
    expect(() => section(changelog, "v0.1.")).toThrow(Failure);
    expect(() =>
      section(
        "## 0.3.0 (2026-12-01)\n\n## 0.2.0 (2026-11-01)\n- x\n",
        "v0.3.0",
      ),
    ).toThrow(Failure);
  });
});

describe("digests.txt", () => {
  const text = [
    `builder linux/amd64  ghcr.io/zeabur-oss/builder@${digest("a")}`,
    `builder index  ghcr.io/zeabur-oss/builder@${digest("b")}`,
    `chart  ghcr.io/zeabur-oss/charts/zeabur-builder@${digest("c")}`,
    "",
  ].join("\n");

  test("names one reference per kind", () => {
    const entries = parseDigests(text);
    expect(recorded(entries, "builder index").toString()).toBe(
      `ghcr.io/zeabur-oss/builder@${digest("b")}`,
    );
    expect(recorded(entries, "chart").repo).toBe(
      "ghcr.io/zeabur-oss/charts/zeabur-builder",
    );
  });

  test("refuses a kind that is missing or twice", () => {
    expect(() => recorded(parseDigests(text), "builder linux/arm64")).toThrow(
      Failure,
    );
    expect(() => recorded(parseDigests(text + text), "chart")).toThrow(Failure);
  });

  test("refuses a reference that is not by digest", () => {
    expect(() => Ref.parse("ghcr.io/zeabur-oss/builder:0.1.1")).toThrow(
      Failure,
    );
  });
});

describe("checksum lists", () => {
  const sum = "a".repeat(64);

  test("map each whole file name to its SHA-256", () => {
    expect(sums(`${sum}  My App.dmg\n${sum} *digests.txt\n`)).toEqual(
      new Map([
        ["My App.dmg", sum],
        ["digests.txt", sum],
      ]),
    );
  });

  test("refuse a line that is not a checksum, or a file twice", () => {
    expect(() => sums("My App.dmg\n")).toThrow(Failure);
    expect(() => sums(`${sum}  a\n${sum}  a\n`)).toThrow(Failure);
  });

  test("sha256 is what sha256sum prints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "release-sha-"));
    const file = join(dir, "f");
    await writeFile(file, "abc");
    expect(await sha256(file)).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    await rm(dir, { recursive: true, force: true });
  });
});

describe("pinDigest", () => {
  const d = digest("d");
  const values = [
    "# The server.",
    "sidecar:",
    "  image:",
    '    digest: ""',
    "image:",
    "  repository: ghcr.io/zeabur-oss/zeabur",
    "  # Set by the release.",
    '  digest: ""',
    "",
    "proxy:",
    "  enabled: true",
    "  image:",
    "    repository: ghcr.io/zeabur-oss/proxy",
    '    digest: ""',
    "",
  ].join("\n");

  test("sets only the digest under the key path and keeps the rest", () => {
    const pinned = pinDigest(values, ["proxy", "image"], d);
    expect(pinned).toBe(
      values.replace(/(proxy:[\s\S]*digest: )""/, `$1"${d}"`),
    );
    const top = pinDigest(values, ["image"], d);
    expect(Bun.YAML.parse(top)).toMatchObject({
      image: { digest: d },
      sidecar: { image: { digest: "" } },
      proxy: { image: { digest: "" } },
    });
    expect(top).toContain("  # Set by the release.\n");
  });

  test("keeps the same pin on retry and refuses a different pin or bad input", () => {
    expect(() => pinDigest(values, ["builder", "image"], d)).toThrow(Failure);
    expect(() => pinDigest(values, ["image", "image"], d)).toThrow(Failure);
    const once = pinDigest(values, ["image"], d);
    expect(pinDigest(once, ["image"], d)).toBe(once);
    expect(() => pinDigest(once, ["image"], digest("e"))).toThrow(
      "is not empty",
    );
    expect(() => pinDigest(values, ["image"], "latest")).toThrow(Failure);
  });
});

describe("against a registry", () => {
  let work: string;
  let registry: ReturnType<typeof Bun.spawn>;
  let host: string;
  let saved: NodeJS.ProcessEnv;
  const calls = async () =>
    (await Bun.file(join(work, "calls.log")).text()).trim().split("\n");
  // How cosign is told to sign: with the Rekor v2 signing config it created for the run.
  const rekorV2Flag = async () => {
    const create =
      "cosign signing-config create --with-default-rekor-v2 --out ";
    const made = (await calls()).find((c) => c.startsWith(create));
    expect(made).toBeDefined();
    return `--signing-config ${made?.slice(create.length)}`;
  };
  const images = () => ({
    "linux/amd64": join(work, "amd64.tar"),
    "linux/arm64": join(work, "arm64.tar"),
  });

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "release-test-"));
    await mkdir(join(work, "bin"));
    for (const tool of ["cosign", "gh"]) {
      const stub = join(work, "bin", tool);
      await writeFile(
        stub,
        `#!/usr/bin/env bash\necho "${tool} $*" >>"$CALLS"\n` +
          `if [[ "$1" == verify ]] && ! grep '^cosign sign ' "$CALLS" | grep -Fq " \${!#}"; then echo 'Error: no signatures found' >&2; exit 1; fi\n` +
          `while [[ $# -gt 0 ]]; do [[ "$1" == --bundle || "$1" == --out ]] && [[ "${tool}" == cosign ]] && echo '{}' >"$2"; shift; done\n`,
      );
      await chmod(stub, 0o755);
    }
    saved = { ...process.env };
    Object.assign(process.env, {
      PATH: `${join(work, "bin")}:${process.env.PATH}`,
      CALLS: join(work, "calls.log"),
      RELEASE_SOURCE_REPOSITORY: "zeabur-oss/smoke",
      RELEASE_SOURCE_REF: "refs/tags/v0.0.1",
    });
    $.env(process.env);
    await writeFile(join(work, "calls.log"), "");
    const port = 5100 + Math.floor(Math.random() * 800);
    host = `localhost:${port}`;
    registry = Bun.spawn(["crane", "registry", "serve", "--address", host], {
      stderr: Bun.file(join(work, "registry.log")),
    });
    for (
      let i = 0;
      i < 50 &&
      (await $`curl -fs http://${host}/v2/`.nothrow().quiet()).exitCode !== 0;
      i++
    )
      await Bun.sleep(100);
    // A docker-save archive with one layer.
    await writeFile(join(work, "data"), "smoke");
    await $`tar -cf layer.tar data`.cwd(work);
    await writeFile(
      join(work, "manifest.json"),
      JSON.stringify([
        {
          Config: "config.json",
          RepoTags: ["smoke:latest"],
          Layers: ["layer.tar"],
        },
      ]),
    );
    for (const architecture of ["amd64", "arm64"]) {
      await writeFile(
        join(work, "config.json"),
        JSON.stringify({
          os: "linux",
          architecture,
          rootfs: {
            type: "layers",
            diff_ids: [`sha256:${await sha256(join(work, "layer.tar"))}`],
          },
        }),
      );
      await $`tar -cf ${architecture}.tar manifest.json config.json layer.tar`.cwd(
        work,
      );
    }
    await $`helm create ${join(work, "smoke")}`.quiet();
    await $`sed -i.bak -e 's/^version: .*/version: 0.0.1/' ${join(work, "smoke", "Chart.yaml")}`;
    await $`helm package ${join(work, "smoke")} --destination ${work}`.quiet();
    await mkdir(join(work, "published"));
  }, 120_000);

  afterAll(async () => {
    registry?.kill();
    process.env = saved;
    $.env(process.env);
    await rm(work, { recursive: true, force: true });
  });

  test("pushImage pushes by digest, attests each image and tags only the index", async () => {
    const out = join(work, "published");
    const index = await pushImage(
      out,
      "smoke",
      `${host}/zeabur-oss/smoke:0.0.1`,
      images(),
    );

    const entries = await readDigests(join(out, "digests.txt"));
    expect(recorded(entries, "smoke index")).toEqual(index);
    const listed = (await $`crane manifest ${index}`.json()).manifests
      .map(
        (m: any) => `${m.platform.os}/${m.platform.architecture} ${m.digest}`,
      )
      .sort();
    expect(listed).toEqual([
      `linux/amd64 ${recorded(entries, "smoke linux/amd64").digest}`,
      `linux/arm64 ${recorded(entries, "smoke linux/arm64").digest}`,
    ]);
    expect((await $`crane ls ${host}/zeabur-oss/smoke`.text()).trim()).toBe(
      "0.0.1",
    );
    // Each platform image and the index have their own provenance.
    expect(await Bun.file(join(out, "subjects.json")).json()).toEqual(
      entries.map((e) => ({ name: e.ref.repo, digest: e.ref.digest })),
    );
    const rekorV2 = await rekorV2Flag();
    const signed = (await calls()).filter((c) =>
      c.startsWith("cosign sign --yes"),
    );
    expect(signed.sort()).toEqual(
      entries.map((e) => `cosign sign --yes ${rekorV2} ${e.ref}`).sort(),
    );
  });

  const writes = async () =>
    (await Bun.file(join(work, "registry.log")).text())
      .split("\n")
      .filter((line) => / (PUT|POST|PATCH|DELETE) /.test(line));

  const image = (label: string) => ({
    label,
    tagged: `${host}/${label}:0.0.1`,
    archives: images(),
  });
  const chart = (name: string) => ({
    ociRepo: `oci://${host}/${name}`,
    chart: join(work, "smoke-0.0.1.tgz"),
  });
  const cli = join(import.meta.dir, "cli.ts");
  const platforms = () =>
    Object.entries(images()).map(([platform, tar]) => `${platform}=${tar}`);
  const run = (out: string, label: string, charts: string) =>
    $`bun ${cli} publish --out ${out} image ${label} ${image(label).tagged} ${platforms()} chart ${charts} ${chart("test").chart}`.quiet();
  const digestOf = async (name: string) =>
    (await $`crane digest ${name}`.text()).trim();
  const signed = async () =>
    (await calls()).filter((line) => line.startsWith("cosign sign "));

  test("pushImage retries an equal version without appending duplicate records", async () => {
    const out = join(work, "retry");
    const push = () => pushImage(out, "retry", image("retry").tagged, images());
    const index = await push();
    const entries = await readDigests(join(out, "digests.txt"));
    const before = await writes();
    expect(await push()).toEqual(index);
    expect(await writes()).toEqual(before);
    expect(await readDigests(join(out, "digests.txt"))).toEqual(entries);
  });

  test("a missing tag reuses the signature on its digest", async () => {
    const input = image("retag");
    const out = join(work, "retag");
    const index = await pushImage(
      out,
      input.label,
      `${host}/retag:candidate`,
      input.archives,
    );
    const before = await signed();
    await publish(out, [input]);
    expect(await digestOf(input.tagged)).toBe(index.digest);
    expect(await signed()).toEqual(before);
  });

  test("an equal retry keeps every manifest, signature and output", async () => {
    const out = join(work, "equal");
    const input = image("equal");
    const pkg = chart("equal");
    const local =
      await $`bun ${cli} image-index ${input.tagged} ${platforms()}`.text();
    const first = await publish(out, [input, pkg]);
    expect(recorded(first, "equal index")).toEqual(Ref.parse(local.trim()));
    const files = async () =>
      Promise.all(
        ["digests.txt", "subjects.json"].map((name) =>
          Bun.file(join(out, name)).text(),
        ),
      );
    const before = await files();
    const pushed = await writes();
    const signatures = await signed();
    await utimes(pkg.chart, 1, 1);
    await run(out, "equal", pkg.ociRepo);
    expect(await files()).toEqual(before);
    expect(await writes()).toEqual(pushed);
    expect(await signed()).toEqual(signatures);
    expect(await digestOf(input.tagged)).toBe(
      recorded(first, "equal index").digest,
    );
    expect(await digestOf(`${host}/equal/smoke:0.0.1`)).toBe(
      recorded(first, "chart").digest,
    );
  }, 15000);

  test("a partial release copies only the missing platform and index", async () => {
    const out = join(work, "partial");
    const done = image("done");
    const partial = image("partial");
    const complete = await publish(join(work, "done"), [done]);
    const amd64 = recorded(complete, "done linux/amd64").digest;
    const arm64 = recorded(complete, "done linux/arm64").digest;
    const index = recorded(complete, "done index").digest;
    const repo = `${host}/partial`;
    await $`crane push ${partial.archives["linux/amd64"]} ${repo}@${amd64}`.quiet();
    const before = await writes();
    const entries = await publish(out, [done, partial]);
    expect(
      (await writes())
        .slice(before.length)
        .filter((line) => line.includes("/manifests/"))
        .map((line) => line.slice(line.indexOf("PUT"))),
    ).toEqual([
      `PUT /v2/partial/manifests/${arm64}`,
      "PUT /v2/partial/manifests/0.0.1",
    ]);
    expect(entries).toEqual([
      ...complete,
      { kind: "partial linux/amd64", ref: new Ref(repo, amd64) },
      { kind: "partial linux/arm64", ref: new Ref(repo, arm64) },
      { kind: "partial index", ref: new Ref(repo, index) },
    ]);
    expect(await digestOf(partial.tagged)).toBe(index);
    expect(await readDigests(join(out, "digests.txt"))).toEqual(entries);
    expect(await Bun.file(join(out, "subjects.json")).json()).toEqual(
      entries.map(({ ref }) => ({ name: ref.repo, digest: ref.digest })),
    );
  }, 15000);

  test("an unsigned existing index is signed and returned for attestation", async () => {
    const input = image("unsigned");
    const out = join(work, "unsigned");
    const repo = `${host}/unsigned`;
    const refs = [];
    for (const tar of Object.values(input.archives)) {
      const hash = (await $`crane digest --tarball ${tar}`.text()).trim();
      await $`crane push ${tar} ${repo}@${hash}`.quiet();
      refs.push("--manifest", `${repo}@${hash}`);
    }
    const index = Ref.parse(
      (
        await $`crane index append --docker-empty-base ${refs} --tag ${input.tagged}`.text()
      ).trim(),
    );
    const before = await writes();
    const entries = await publish(out, [input]);
    expect(recorded(entries, "unsigned index")).toEqual(index);
    expect(await writes()).toEqual(before);
    expect(await signed()).toContain(
      `cosign sign --yes ${await rekorV2Flag()} ${index}`,
    );
    expect(await Bun.file(join(out, "subjects.json")).json()).toContainEqual({
      name: repo,
      digest: index.digest,
    });
  });

  test("a later image conflict stops the entire release before writes", async () => {
    const input = image("conflict");
    const expected = await imageIndex(input);
    await pushImage(join(work, "other-image"), input.label, input.tagged, {
      "linux/amd64": input.archives["linux/amd64"],
    });
    const found = await digestOf(input.tagged);
    const out = join(work, "image-conflict");
    const before = await writes();
    const signatures = await signed();
    await expect(publish(out, [image("first"), input])).rejects.toThrow(
      `${input.tagged}: expected ${expected.digest}, found ${found}`,
    );
    expect(await writes()).toEqual(before);
    expect(await signed()).toEqual(signatures);
    expect(existsSync(out)).toBe(false);
  });

  test("equal chart bytes cannot excuse a different manifest", async () => {
    const pkg = chart("annotations");
    const expected = await pushChart(
      join(work, "fixed"),
      chart("fixed").ociRepo,
      pkg.chart,
    );
    await utimes(pkg.chart, 1700000000, 1700000000);
    await $`helm push ${pkg.chart} ${pkg.ociRepo} --plain-http`.quiet();
    const name = `${host}/annotations/smoke:0.0.1`;
    const found = await digestOf(name);
    const before = await writes();
    await expect(
      pushChart(join(work, "annotations"), pkg.ociRepo, pkg.chart),
    ).rejects.toThrow(`${name}: expected ${expected.digest}, found ${found}`);
    expect(await writes()).toEqual(before);
  });

  test("a chart conflict stops the CLI before the first image write", async () => {
    const pkg = chart("conflicting");
    const expected = await pushChart(
      join(work, "expected"),
      chart("expected").ociRepo,
      pkg.chart,
    );
    const name = `${host}/conflicting/smoke:0.0.1`;
    const other = join(work, "other");
    await mkdir(other);
    await writeFile(join(work, "smoke", "values.yaml"), "replicaCount: 7\n");
    await $`helm package ${join(work, "smoke")} --destination ${other}`.quiet();
    await $`helm push ${join(other, "smoke-0.0.1.tgz")} ${pkg.ociRepo} --plain-http`.quiet();
    const found = await digestOf(name);
    const out = join(work, "chart-conflict");
    const before = await writes();
    const signatures = await signed();
    const result = await run(out, "first", pkg.ociRepo).nothrow();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      `${name}: expected ${expected.digest}, found ${found}`,
    );
    expect(await writes()).toEqual(before);
    expect(await signed()).toEqual(signatures);
    expect(existsSync(out)).toBe(false);
  });

  test("a refused read is not a missing chart", async () => {
    const refused = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/v2/") return new Response();
        return Response.json(
          { errors: [{ code: "DENIED", message: "cannot read NAME_UNKNOWN" }] },
          { status: 403 },
        );
      },
    });
    try {
      const out = join(work, "refused");
      const before = await writes();
      const signatures = await signed();
      const result = await run(
        out,
        "first",
        `oci://localhost:${refused.port}/charts`,
      ).nothrow();
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        `cannot check localhost:${refused.port}/charts/smoke:0.0.1`,
      );
      expect(result.stderr.toString()).toContain("DENIED");
      expect(await writes()).toEqual(before);
      expect(await signed()).toEqual(signatures);
      expect(existsSync(out)).toBe(false);
    } finally {
      refused.stop(true);
    }
  });

  test("pushImage refuses an image for another platform before it pushes or records any", async () => {
    const out = join(work, "wrong");
    await mkdir(out);
    const before = await calls();
    const wrong = pushImage(out, "smoke", `${host}/zeabur-oss/smoke:0.0.2`, {
      "linux/amd64": join(work, "amd64.tar"),
      "linux/arm64": join(work, "amd64.tar"),
    });
    await expect(wrong).rejects.toThrow("is not a linux/arm64 image");
    expect(await Bun.file(join(out, "digests.txt")).exists()).toBe(false);
    expect(await calls()).toEqual(before);
  });

  test("verifyImage accepts what was pushed and refuses swapped digests", async () => {
    const digests = join(work, "published", "digests.txt");
    const index = await verifyImage(digests, "smoke", [
      "linux/amd64",
      "linux/arm64",
    ]);
    expect(index.repo).toBe(`${host}/zeabur-oss/smoke`);
    const attested = (await calls()).filter((c) =>
      c.startsWith("gh attestation verify"),
    );
    for (const e of await readDigests(digests))
      expect(attested.some((c) => c.includes(`oci://${e.ref} `))).toBe(true);

    const swapped = join(work, "swapped.txt");
    const text = await Bun.file(digests).text();
    await writeFile(
      swapped,
      text
        .replace("linux/amd64", "linux/TMP")
        .replace("linux/arm64", "linux/amd64")
        .replace("linux/TMP", "linux/arm64"),
    );
    await expect(
      verifyImage(swapped, "smoke", ["linux/amd64", "linux/arm64"]),
    ).rejects.toThrow("the index");
  });

  test("pushChart pushes, checks and signs; verifyChart reads it back", async () => {
    const out = join(work, "published");
    const chart = join(work, "smoke-0.0.1.tgz");
    const ref = await pushChart(out, `oci://${host}/zeabur-oss/charts`, chart);
    expect(ref.repo).toBe(`${host}/zeabur-oss/charts/smoke`);
    expect(
      recorded(await readDigests(join(out, "digests.txt")), "chart"),
    ).toEqual(ref);
    const rekorV2 = await rekorV2Flag();
    expect(await calls()).toContain(`cosign sign --yes ${rekorV2} ${ref}`);

    expect(await verifyChart(join(out, "digests.txt"), chart)).toEqual(ref);
    await $`helm pull oci://${ref.repo} --version 0.0.1 --plain-http --destination ${out}`.quiet();
    expect(await sha256(join(out, "smoke-0.0.1.tgz"))).toBe(
      await sha256(chart),
    );
    const other = join(work, "other.tgz");
    await writeFile(other, "not the chart");
    await expect(verifyChart(join(out, "digests.txt"), other)).rejects.toThrow(
      "is not",
    );
  });

  test("Docker smoke test publishes both saved architectures", async () => {
    const archives: Record<string, string> = {};
    for (const arch of ["amd64", "arm64"]) {
      await $`printf 'FROM scratch\nCOPY index.ts /\n' | docker build -q --platform linux/${arch} --tag release-test:${arch} --file - .`
        .cwd(import.meta.dir)
        .quiet();
      const tar = join(work, `docker-${arch}.tar`);
      await $`docker image save --output ${tar} release-test:${arch}`;
      archives[`linux/${arch}`] = tar;
    }
    const out = join(work, "docker-images");
    await mkdir(out);
    const index = await pushImage(
      out,
      "docker",
      `${host}/docker:0.0.1`,
      archives,
    );
    expect(
      await verifyImage(
        join(out, "digests.txt"),
        "docker",
        Object.keys(archives),
      ),
    ).toEqual(index);
  }, 120_000);

  test("checksums and verifyAssets cover exactly the assets", async () => {
    const assets = join(work, "assets");
    await mkdir(assets);
    await cp(
      join(work, "published", "digests.txt"),
      join(assets, "digests.txt"),
    );
    await cp(join(work, "smoke-0.0.1.tgz"), join(assets, "smoke-0.0.1.tgz"));
    await writeFile(join(assets, "My App.dmg"), "an app");
    await checksums(assets);
    expect([
      ...sums(await Bun.file(join(assets, "SHA256SUMS")).text()).keys(),
    ]).toEqual(["My App.dmg", "digests.txt", "smoke-0.0.1.tgz"]);
    expect(await calls()).toContain(
      `cosign sign-blob --yes ${await rekorV2Flag()} --bundle ${join(assets, "SHA256SUMS.sigstore.json")} ${join(assets, "SHA256SUMS")}`,
    );
    await verifyAssets(assets);

    await writeFile(join(assets, "extra.txt"), "extra");
    await expect(verifyAssets(assets)).rejects.toThrow("not the assets");
  });
});

describe("checkTag", () => {
  let repo: string;
  let changelog: string;
  const git = (...args: string[]) => $`git -C ${repo} ${args}`.quiet();

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "release-check-tag-"));
    changelog = join(repo, "CHANGELOG.md");
    await writeFile(
      changelog,
      "# Changelog\n\n## 0.2.0-rc.1 (2026-11-18)\n\n- A candidate.\n\n## 0.1.1 (2026-11-01)\n\n- One fix.\n",
    );
    await git("init", "--quiet", "--initial-branch=main");
    await git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "main",
    );
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("checkout", "--quiet", "-b", "side");
    await git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "side",
    );
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const check = async (tag: string, versions: string[], rehearsal: boolean) => {
    const cwd = process.cwd();
    process.chdir(repo);
    try {
      await checkTag(tag, changelog, versions, rehearsal);
    } finally {
      process.chdir(cwd);
    }
  };

  test("accepts a release or a pre-release that every manifest gives, with a section", async () => {
    await check("v0.1.1", ["0.1.1", "0.1.1"], true);
    await check("v0.2.0-rc.1", [], true);
  });

  test("refuses a tag that is not v and SemVer without build metadata", async () => {
    for (const tag of [
      "0.1.1",
      "v0.1",
      "v01.1.1",
      "v0.1.1+build.1",
      "v0.1.1-",
      "vfoo",
    ])
      await expect(check(tag, [], true)).rejects.toThrow(
        `${tag} is not v and SemVer without build metadata`,
      );
  });

  test("refuses a tag that a manifest does not give", async () => {
    await expect(check("v0.1.1", ["0.1.1", "0.1.0"], true)).rejects.toThrow(
      "v0.1.1 is not v0.1.0",
    );
  });

  test("refuses a tag without a CHANGELOG.md section", async () => {
    await expect(check("v0.3.0", [], true)).rejects.toThrow(
      "CHANGELOG.md has no section for 0.3.0",
    );
  });

  test("refuses HEAD off main unless it is a rehearsal", async () => {
    await expect(check("v0.1.1", [], false)).rejects.toThrow(
      "v0.1.1 is not on main",
    );
    await git("checkout", "--quiet", "main");
    await check("v0.1.1", [], false);
  });
});

describe("draft", () => {
  let work: string;
  let assets: string;
  let changelog: string;
  let saved: NodeJS.ProcessEnv;
  const calls = async () =>
    (await Bun.file(join(work, "calls.log")).text()).trim().split("\n");
  // gh lists the releases in $GH_RELEASES as `<id> <draft>` lines and logs every call.
  // Bun's shell copies process.env when it is first used, and on $.env only.
  const run = async (releases: string, tag = "v0.0.1", docs?: string) => {
    await rm(join(work, "calls.log"), { force: true });
    process.env.GH_RELEASES = releases;
    $.env(process.env);
    await draft(changelog, tag, assets, "Smoke", docs);
    return calls();
  };

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "release-draft-"));
    await mkdir(join(work, "bin"));
    await writeFile(
      join(work, "bin", "gh"),
      '#!/usr/bin/env bash\necho "gh $*" >>"$CALLS"\n' +
        '[[ "$1 $2" != "api --paginate" ]] || printf %s "$GH_RELEASES"\n',
    );
    await chmod(join(work, "bin", "gh"), 0o755);
    assets = join(work, "assets");
    await mkdir(assets);
    await writeFile(join(assets, "app.tar.gz"), "app");
    await writeFile(join(assets, "SHA256SUMS"), "sums");
    changelog = join(work, "CHANGELOG.md");
    await writeFile(
      changelog,
      "# Changelog\n\n## 0.0.2-rc.1 (2026-11-18)\n\n- A candidate.\n\n## 0.0.1 (2026-11-01)\n\n- One fix.\n",
    );
    saved = { ...process.env };
    Object.assign(process.env, {
      PATH: `${join(work, "bin")}:${process.env.PATH}`,
      CALLS: join(work, "calls.log"),
    });
  });

  afterAll(async () => {
    process.env = saved;
    $.env(process.env);
    await rm(work, { recursive: true, force: true });
  });

  test("creates the draft with its title, notes and files in one call", async () => {
    const log = await run("", "v0.0.1", "https://oss.zeabur.com/docs/smoke/");
    // The notes span lines, so the one call is several lines of the log.
    expect(log.slice(1).join("\n")).toBe(
      "gh release create v0.0.1 --verify-tag --draft --title Smoke v0.0.1 --notes - One fix.\n\n" +
        "Install, upgrade and verify: [oss.zeabur.com/docs/smoke](https://oss.zeabur.com/docs/smoke/)\n" +
        ` ${join(assets, "SHA256SUMS")} ${join(assets, "app.tar.gz")}`,
    );
  });

  test("marks a pre-release", async () => {
    const log = await run("", "v0.0.2-rc.1");
    expect(log[1]).toBe(
      "gh release create v0.0.2-rc.1 --verify-tag --draft --prerelease --title Smoke v0.0.2-rc.1 --notes - A candidate.",
    );
  });

  test("replaces a draft an earlier run left", async () => {
    const log = await run("41 true\n");
    expect(log[1]).toBe("gh api -X DELETE repos/{owner}/{repo}/releases/41");
    expect(log[2]).toStartWith("gh release create v0.0.1 ");
  });

  test("refuses a published release before it changes anything", async () => {
    await expect(run("41 true\n42 false\n")).rejects.toThrow(
      "release v0.0.1 is already published",
    );
    expect(await calls()).toHaveLength(1);
  });

  test("unpublished passes a tag with no release or only drafts", async () => {
    process.env.GH_RELEASES = "41 true\n";
    $.env(process.env);
    expect(await unpublished("v0.0.1")).toEqual(["41"]);
    process.env.GH_RELEASES = "";
    $.env(process.env);
    expect(await unpublished("v0.0.1")).toEqual([]);
  });

  test("unpublished refuses a published release", async () => {
    process.env.GH_RELEASES = "42 false\n";
    $.env(process.env);
    await expect(unpublished("v0.0.1")).rejects.toThrow(
      "release v0.0.1 is already published",
    );
  });

  test("refuses a directory without files", async () => {
    const empty = join(work, "empty");
    await mkdir(empty);
    await expect(draft(changelog, "v0.0.1", empty, "Smoke")).rejects.toThrow(
      "has no files",
    );
  });
});

describe("the command", () => {
  const cli = join(import.meta.dir, "cli.ts");

  test("notes prints the section and the docs link", async () => {
    const dir = await mkdtemp(join(tmpdir(), "release-notes-"));
    await writeFile(
      join(dir, "CHANGELOG.md"),
      "# Changelog\n\n## 0.1.1 (2026-10-28)\n\n- One fix.\n",
    );
    const out =
      await $`bun ${cli} notes ${join(dir, "CHANGELOG.md")} v0.1.1 --docs https://oss.zeabur.com/docs/builder/`.text();
    expect(out).toBe(
      "- One fix.\n\nInstall, upgrade and verify: [oss.zeabur.com/docs/builder](https://oss.zeabur.com/docs/builder/)\n",
    );
    await rm(dir, { recursive: true, force: true });
  });

  test("check-tag takes each manifest's version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "release-check-tag-cli-"));
    await writeFile(
      join(dir, "CHANGELOG.md"),
      "# Changelog\n\n## 0.1.1 (2026-10-28)\n\n- One fix.\n",
    );
    const run = (...versions: string[]) =>
      $`bun ${cli} check-tag v0.1.1 --changelog ${join(dir, "CHANGELOG.md")} ${versions.flatMap((v) => ["--version", v])} --rehearsal`
        .nothrow()
        .quiet();
    expect((await run("0.1.1", "0.1.1")).exitCode).toBe(0);
    const bad = await run("0.1.1", "0.1.0");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toBe(
      "zeabur-oss-release: v0.1.1 is not v0.1.0\n",
    );
    await rm(dir, { recursive: true, force: true });
  });

  test("refuses what it does not know", async () => {
    const bad = await $`bun ${cli} push-image x`.nothrow().quiet();
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("usage:");
  });
});
