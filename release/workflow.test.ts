// Exercise the actual preview step without a token or a remote branch.
import { expect, test } from "bun:test";

const workflow = Bun.YAML.parse(
  await Bun.file(".github/workflows/release-pr.yml").text(),
) as {
  jobs: { prepare: { steps: { id?: string; run: string }[] } };
};
const preview = workflow.jobs.prepare.steps.find(
  (step) => step.id === "preview",
)!.run;

function select(body: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(
    [
      "bash",
      "-eo",
      "pipefail",
      "-c",
      [
        'git() { return "$GIT_STATUS"; }',
        'gh() { echo "$BODY"; }',
        "GITHUB_OUTPUT=$(mktemp)",
        `trap 'rm -f "$GITHUB_OUTPUT"' EXIT`,
        "(",
        preview,
        ") >/dev/null",
        'cat "$GITHUB_OUTPUT"',
      ].join("\n"),
    ],
    {
      env: {
        ...process.env,
        BODY: body,
        GIT_STATUS: "0",
        GITHUB_EVENT_NAME: "push",
        VERSION: "",
        PRERELEASE: "",
        ...env,
      },
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

test("new changes start one preview and an empty tree skips it", () => {
  expect(select("")).toContain("run=true");
  expect(select("", { GIT_STATUS: "1" })).not.toContain("run=true");
});
test("a manual choice survives a refresh", () => {
  expect(select("<!-- release version= prerelease=rc -->\nNotes")).toContain(
    "prerelease=rc",
  );
  expect(select("<!-- release version=v1.0.0 prerelease= -->")).toContain(
    "version=v1.0.0",
  );
  expect(
    select("", {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      VERSION: "v2.0.0",
      GIT_STATUS: "1",
    }),
  ).toContain("version=v2.0.0");
});
test("an old or edited PR without a valid marker is left alone", () => {
  expect(select("Manual notes")).not.toContain("run=true");
  expect(
    select("<!-- release version=v1.2.3\nother=x prerelease= -->"),
  ).not.toContain("run=true");
});
