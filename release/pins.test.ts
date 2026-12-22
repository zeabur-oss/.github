// The pins of other zeabur-oss releases and the deps-current check. Fixtures and a stand-in for
// the latest versions: no test calls GitHub or npm. Run with `bun test release/pins.test.ts`.
import { $ } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Failure } from "./index";
import {
  cargoPins,
  depsCurrent,
  depsReport,
  findPins,
  flakePins,
  npmPins,
  xtaskPin,
} from "./pins";

describe("cargoPins", () => {
  test("a git dependency with a tag, in any table", () => {
    const text = `
[workspace.dependencies]
zeabur-builder-api = { git = "https://github.com/zeabur-oss/builder", tag = "v0.3.1" }
serde = "1"

[dependencies.identity-client]
git = "https://github.com/zeabur-oss/identity.git"
tag = "v0.3.5"

[target.'cfg(unix)'.dev-dependencies]
catalog = { git = "https://github.com/zeabur-oss/catalog", tag = "v0.6.3", features = ["x"] }
`;
    expect(cargoPins(text, "Cargo.toml")).toEqual([
      { dep: "zeabur-oss/builder", version: "v0.3.1", file: "Cargo.toml" },
      { dep: "zeabur-oss/identity", version: "v0.3.5", file: "Cargo.toml" },
      { dep: "zeabur-oss/catalog", version: "v0.6.3", file: "Cargo.toml" },
    ]);
  });
  test("a commit, a branch, other repositories and registry crates are not pins", () => {
    const text = `
[dependencies]
a = { git = "https://github.com/zeabur-oss/.github", rev = "524114afd5e6616c12966c3b54cc5ffdc5a44805" }
b = { git = "https://github.com/zeabur-oss/builder", branch = "main" }
c = { git = "https://github.com/someone/else", tag = "v1.0.0" }
d = { version = "1.2.3" }
`;
    expect(cargoPins(text, "Cargo.toml")).toEqual([]);
  });
});

describe("flakePins", () => {
  const file = "flake.nix";
  test("inputs and release download URLs", () => {
    const text = `{
  inputs.identity.url = "github:zeabur-oss/identity/v0.3.5";
  inputs.nix-bun = { url = "github:zeabur-oss/nix-bun/v1.2.0?dir=x"; };
  src = pkgs.fetchurl {
    url = "https://github.com/zeabur-oss/builder/releases/download/v0.3.1/builder-x86_64.tar.gz";
  };
}`;
    expect(flakePins(text, file)).toEqual([
      { dep: "zeabur-oss/identity", version: "v0.3.5", file },
      { dep: "zeabur-oss/nix-bun", version: "v1.2.0", file },
      { dep: "zeabur-oss/builder", version: "v0.3.1", file },
    ]);
  });
  test("a branch, a commit and other owners are not pins", () => {
    const text = `
  a.url = "github:zeabur-oss/identity";
  b.url = "github:zeabur-oss/identity/main";
  c.url = "github:zeabur-oss/.github/524114afd5e6616c12966c3b54cc5ffdc5a44805";
  d.url = "github:NixOS/nixpkgs/nixos-unstable";
  e.url = "https://github.com/other/x/releases/download/v1.0.0/x.tar.gz";
`;
    expect(flakePins(text, file)).toEqual([]);
  });
});

describe("xtaskPin", () => {
  test("the file name gives the repository, the content the tag", () => {
    expect(xtaskPin("v0.3.5\n", "xtask/pins/zeabur-identity")).toEqual([
      {
        dep: "zeabur-oss/identity",
        version: "v0.3.5",
        file: "xtask/pins/zeabur-identity",
      },
    ]);
  });
  test("a file that is not zeabur-<repo> is left alone", () => {
    expect(xtaskPin("# Pins\n", "xtask/pins/README.md")).toEqual([]);
  });
  test("a file that holds no tag fails", () => {
    expect(() => xtaskPin("main\n", "xtask/pins/zeabur-builder")).toThrow(
      Failure,
    );
  });
});

describe("npmPins", () => {
  const file = "package.json";
  test("dependency fields and bun catalogs", () => {
    const text = JSON.stringify({
      devDependencies: { "@zeabur-oss/design-system": "1.4.0" },
      dependencies: { "@zeabur-oss/ui": "^2.0.1", react: "19.0.0" },
      catalog: { "@zeabur-oss/tokens": "0.9.0" },
      workspaces: {
        packages: ["web"],
        catalog: { "@zeabur-oss/icons": "3.1.0" },
        catalogs: { next: { "@zeabur-oss/kit": "0.2.0" } },
      },
    });
    expect(npmPins(text, file).map((p) => `${p.dep} ${p.version}`)).toEqual([
      "@zeabur-oss/ui 2.0.1",
      "@zeabur-oss/design-system 1.4.0",
      "@zeabur-oss/tokens 0.9.0",
      "@zeabur-oss/icons 3.1.0",
      "@zeabur-oss/kit 0.2.0",
    ]);
  });
  test("references, links and git dependencies name no version", () => {
    const text = JSON.stringify({
      dependencies: {
        "@zeabur-oss/a": "catalog:",
        "@zeabur-oss/b": "workspace:*",
        "@zeabur-oss/c": "link:.",
        "@zeabur-oss/release": "github:zeabur-oss/.github#524114a",
      },
    });
    expect(npmPins(text, file)).toEqual([]);
  });
});

// A scratch git repository with the files, as the root of depsCurrent.
let dir = "";
async function repo(files: Record<string, string>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "pins-"));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await Bun.write(join(dir, name), text);
  }
  await $`git -C ${dir} init -q && git -C ${dir} add -A`.quiet();
  return dir;
}
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = "";
});

const latest = (known: Record<string, string>) => async (dep: string) => {
  if (!(dep in known)) throw new Failure("has no release");
  return known[dep];
};

describe("findPins", () => {
  test("reads each kind by its file name", () => {
    const files = new Map([
      [
        "Cargo.toml",
        '[dependencies]\na = { git = "https://github.com/zeabur-oss/catalog", tag = "v0.6.3" }\n',
      ],
      ["flake.nix", 'x.url = "github:zeabur-oss/identity/v0.3.5";'],
      ["xtask/pins/zeabur-builder", "v0.3.1\n"],
      ["web/package.json", '{"dependencies":{"@zeabur-oss/ui":"1.0.0"}}'],
      ["README.md", "github:zeabur-oss/identity/v0.0.1"],
    ]);
    expect(findPins(files).map((p) => p.dep)).toEqual([
      "zeabur-oss/catalog",
      "zeabur-oss/identity",
      "zeabur-oss/builder",
      "@zeabur-oss/ui",
    ]);
  });
});

describe("findPins of a file that does not parse", () => {
  test("fails with the file name", () => {
    expect(() => findPins(new Map([["web/package.json", "{"]]))).toThrow(
      "web/package.json cannot be read",
    );
  });
});

describe("depsCurrent", () => {
  test("a repository with no pins passes without a lookup", async () => {
    const root = await repo({
      "Cargo.toml": '[dependencies]\nserde = "1"\n',
      "README.md": "nothing",
    });
    await depsCurrent(root, async () => {
      throw new Error("looked up");
    });
  });
  test("pins at the latest release pass, a newer one too", async () => {
    const root = await repo({
      "flake.nix": 'x.url = "github:zeabur-oss/identity/v0.3.6";',
      "xtask/pins/zeabur-builder": "v0.4.0-rc.1\n",
    });
    await depsCurrent(
      root,
      latest({
        "zeabur-oss/identity": "v0.3.6",
        "zeabur-oss/builder": "v0.3.2",
      }),
    );
  });
  test("the PR shows both ready and blocking pins before the required check", async () => {
    const root = await repo({
      "xtask/pins/zeabur-builder": "v0.3.1\n",
      "flake.nix":
        'a.url = "github:zeabur-oss/catalog/v0.7.0"; b.url = "github:zeabur-oss/catalog/v0.7.0";',
      "web/package.json": '{"dependencies":{"@zeabur-oss/ui":"1.0.0"}}',
    });
    const report = await depsReport(
      root,
      latest({
        "zeabur-oss/builder": "v0.3.2",
        "zeabur-oss/catalog": "v0.7.0",
        "@zeabur-oss/ui": "1.0.0",
      }),
    );
    expect(report.match(/zeabur-oss\/catalog/g)).toHaveLength(1);
    expect(report).toContain(
      "zeabur-oss/builder | v0.3.1 | v0.3.2 | xtask/pins/zeabur-builder | Update required",
    );
    expect(report).toContain(
      "@zeabur-oss/ui | 1.0.0 | 1.0.0 | web/package.json | Ready",
    );
  });
  test("reports repositories with no pins without querying the registry", async () => {
    expect(
      await depsReport(await repo({ "package.json": "{}" }), latest({})),
    ).toContain("No versioned");
  });
  test("one message lists each pin behind with its versions and files", async () => {
    const root = await repo({
      "Cargo.toml":
        '[dependencies]\na = { git = "https://github.com/zeabur-oss/builder", tag = "v0.3.1" }\nb = { git = "https://github.com/zeabur-oss/catalog", tag = "v0.6.5" }\n',
      "xtask/pins/zeabur-identity": "v0.3.5\n",
      "flake.nix": 'x.url = "github:zeabur-oss/identity/v0.3.5";',
      "web/package.json": '{"devDependencies":{"@zeabur-oss/ui":"1.0.0"}}',
    });
    const error = await depsCurrent(
      root,
      latest({
        "zeabur-oss/builder": "v0.3.2",
        "zeabur-oss/catalog": "v0.6.5",
        "zeabur-oss/identity": "v0.3.6",
        "@zeabur-oss/ui": "1.0.0",
      }),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(Failure);
    expect(error.message).toContain(
      "zeabur-oss/builder: pinned v0.3.1, latest v0.3.2\n  Cargo.toml",
    );
    expect(error.message).toContain(
      "zeabur-oss/identity: pinned v0.3.5, latest v0.3.6\n  flake.nix\n  xtask/pins/zeabur-identity",
    );
    expect(error.message).not.toContain("catalog");
    expect(error.message).not.toContain("@zeabur-oss/ui");
  });
  test("an npm package behind its latest dist-tag fails", async () => {
    const root = await repo({
      "package.json": '{"catalog":{"@zeabur-oss/design-system":"1.4.0"}}',
    });
    await expect(
      depsCurrent(root, latest({ "@zeabur-oss/design-system": "1.5.0" })),
    ).rejects.toThrow("@zeabur-oss/design-system: pinned 1.4.0, latest 1.5.0");
  });
  test("a lookup that fails fails the check", async () => {
    const root = await repo({
      "flake.nix": 'x.url = "github:zeabur-oss/identity/v0.3.6";',
    });
    await expect(depsCurrent(root, latest({}))).rejects.toThrow(
      "zeabur-oss/identity: has no release",
    );
  });
  test("untracked files are not read", async () => {
    const root = await repo({ "README.md": "x" });
    await Bun.write(
      join(root, "package.json"),
      '{"dependencies":{"@zeabur-oss/ui":"1.0.0"}}',
    );
    await depsCurrent(root, latest({}));
  });
});
