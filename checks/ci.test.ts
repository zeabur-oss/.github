import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(action: string, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ci-"));
  try {
    const summary = join(dir, "summary");
    writeFileSync(summary, "");
    const yaml = readFileSync(
      join(import.meta.dir, "../actions", action, "action.yml"),
      "utf8",
    );
    const workflow = Bun.YAML.parse(yaml) as {
      runs: { steps: { run: string }[] };
    };
    const script = [
      'gh() { echo "$JOBS"; return "$API_STATUS"; }',
      'nix() { echo "$LOG"; return "$STATUS"; }',
      workflow.runs.steps[0]!.run,
    ].join("\n");
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: summary,
        API_STATUS: "0",
        ...env,
      },
    });
    return { status: result.exitCode, summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("skipped jobs do not block a successful run", () => {
  expect(
    run("ci-result", {
      RESULTS: '{"test":{"result":"success"},"cluster":{"result":"skipped"}}',
    }),
  ).toEqual({ status: 0, summary: "" });
});
test("report a failed matrix entry and the step", () => {
  const result = run("ci-result", {
    RESULTS: '{"cluster":{"result":"failure"}}',
    JOBS: JSON.stringify({
      jobs: [
        {
          name: "Cluster (k3s)",
          html_url: "https://example.org/job",
          conclusion: "failure",
          steps: [{ name: "Install", conclusion: "failure" }],
        },
      ],
    }),
  });
  expect(result.status).toBe(1);
  expect(result.summary).toContain(
    "[Cluster (k3s)](https://example.org/job) — Install",
  );
});
test("missing job links cannot hide cancellation", () => {
  const result = run("ci-result", {
    RESULTS: '{"test":{"result":"cancelled"}}',
    API_STATUS: "1",
  });
  expect(result.status).toBe(1);
  expect(result.summary).toContain("test (cancelled)");
});
test("report Rust and Bun failures once and preserve the test exit code", () => {
  const result = run("ci-test", {
    STATUS: "101",
    LOG: "\x1b[31;1m FAIL \x1b[0m crate::test\nthread 'test' panicked at src/lib.rs:42\n(fail) button\n(fail) button",
  });
  expect(result.status).toBe(101);
  expect(result.summary).toContain("FAIL  crate::test");
  expect(result.summary).toContain("src/lib.rs:42");
  expect(result.summary.match(/button/g)).toHaveLength(1);
});
test("a successful run needs no failure summary", () => {
  expect(run("ci-test", { STATUS: "0" })).toEqual({ status: 0, summary: "" });
});
