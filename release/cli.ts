#!/usr/bin/env bun
// The zeabur-oss-release command the shared workflows run; index.ts has the functions.
import { $ } from "bun";
import { parseArgs } from "node:util";
import { changeset, prepareRelease } from "./changes";
import { depsCurrent, depsReport } from "./pins";
import {
  type Chart,
  type Image,
  imageIndex,
  publish,
  chartPins,
  checkTag,
  checksums,
  draft,
  Failure,
  notes,
  pinDigest,
  pushChart,
  pushImage,
  unpublished,
  verifyAssets,
  verifyChart,
  verifyImage,
} from "./index";

const usage = `usage:
  zeabur-oss-release notes <CHANGELOG.md> <vX.Y.Z> [--docs <url>]
  zeabur-oss-release check-tag <vX.Y.Z> --changelog <CHANGELOG.md> [--version <X.Y.Z>]... [--rehearsal]
  zeabur-oss-release unpublished <vX.Y.Z>
  zeabur-oss-release checksums <dir>
  zeabur-oss-release draft <CHANGELOG.md> <vX.Y.Z> <dir> --name <product> [--docs <url>]
  zeabur-oss-release verify-assets <dir>
  zeabur-oss-release publish --out <dir> (image <label> <repo:tag> <os/arch=archive.tar>... | chart <oci://repo> <chart.tgz>)...
  zeabur-oss-release image-index <repo:tag> <os/arch=archive.tar>...
  zeabur-oss-release push-image --out <dir> [--label <name>] [--pin <values.yaml>:<key>] <repo:tag> <os/arch=archive.tar>...
  zeabur-oss-release push-chart --out <dir> <oci://repo> <chart.tgz>
  zeabur-oss-release pin-digest <values.yaml> <key.path> <sha256:digest>
  zeabur-oss-release verify-image --digests <file> [--label <name>] [--chart <chart.tgz> --key <key>] <os/arch>...
  zeabur-oss-release verify-chart --digests <file> <chart.tgz>
  zeabur-oss-release changeset <base> <head> <title> [--none]
  zeabur-oss-release prepare-release [--version <vX.Y.Z>] [--prerelease <label>]
  zeabur-oss-release deps-report [<dir>]
  zeabur-oss-release deps-current [<dir>]`;

function archives(args: string[]) {
  const files: Record<string, string> = {};
  for (const arg of args) {
    const at = arg.indexOf("=");
    const platform = arg.slice(0, at);
    if (at < 1 || at === arg.length - 1 || platform in files)
      throw new Failure(usage);
    files[platform] = arg.slice(at + 1);
  }
  if (!args.length) throw new Failure(usage);
  return files;
}

function artifacts(args: string[]): (Image | Chart)[] {
  const inputs: (Image | Chart)[] = [];
  for (let i = 0; i < args.length;) {
    const type = args[i++];
    if (i + 2 > args.length) throw new Failure(usage);
    if (type === "chart") inputs.push({ ociRepo: args[i++], chart: args[i++] });
    else if (type === "image") {
      const label = args[i++];
      const tagged = args[i++];
      const start = i;
      while (args[i]?.includes("=")) i++;
      inputs.push({ label, tagged, archives: archives(args.slice(start, i)) });
    } else throw new Failure(usage);
  }
  return inputs;
}

async function main(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        docs: { type: "string" },
        name: { type: "string" },
        none: { type: "boolean" },
        version: { type: "string", multiple: true },
        changelog: { type: "string" },
        rehearsal: { type: "boolean" },
        prerelease: { type: "string" },
        out: { type: "string" },
        label: { type: "string" },
        digests: { type: "string" },
        pin: { type: "string" },
        chart: { type: "string" },
        key: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch {
    throw new Failure(usage);
  }
  const {
    values,
    positionals: [command, ...rest],
  } = parsed;
  const only = (...names: string[]) =>
    Object.keys(values).every((k) => names.includes(k));
  if (command === "notes" && rest.length === 2 && only("docs"))
    process.stdout.write(await notes(rest[0], rest[1], values.docs));
  else if (
    command === "check-tag" &&
    rest.length === 1 &&
    values.changelog &&
    only("changelog", "version", "rehearsal")
  )
    await checkTag(
      rest[0],
      values.changelog,
      values.version ?? [],
      values.rehearsal === true,
    );
  else if (command === "unpublished" && rest.length === 1 && only())
    await unpublished(rest[0]);
  else if (command === "checksums" && rest.length === 1 && only())
    await checksums(rest[0]);
  else if (
    command === "draft" &&
    rest.length === 3 &&
    values.name &&
    only("name", "docs")
  )
    await draft(rest[0], rest[1], rest[2], values.name, values.docs);
  else if (command === "verify-assets" && rest.length === 1 && only())
    await verifyAssets(rest[0]);
  else if (command === "publish" && rest.length && values.out && only("out"))
    await publish(values.out, artifacts(rest));
  else if (command === "image-index" && rest.length >= 2 && only())
    console.log(
      String(
        await imageIndex({
          label: "",
          tagged: rest[0],
          archives: archives(rest.slice(1)),
        }),
      ),
    );
  else if (
    command === "push-image" &&
    rest.length >= 2 &&
    values.out &&
    only("out", "label", "pin")
  ) {
    const pin = values.pin?.split(":");
    if (pin && (pin.length !== 2 || !pin[0] || !pin[1]))
      throw new Failure(usage);
    const index = await pushImage(
      values.out,
      values.label ?? "",
      rest[0],
      archives(rest.slice(1)),
    );
    if (pin) {
      const [file, key] = pin;
      const valuesFile = Bun.file(file);
      await Bun.write(
        valuesFile,
        pinDigest(await valuesFile.text(), key.split("."), index.digest),
      );
    }
    console.log(String(index));
  } else if (
    command === "push-chart" &&
    rest.length === 2 &&
    values.out &&
    only("out")
  ) {
    console.log(String(await pushChart(values.out, rest[0], rest[1])));
  } else if (command === "pin-digest" && rest.length === 3 && only()) {
    const file = Bun.file(rest[0]);
    await Bun.write(
      file,
      pinDigest(await file.text(), rest[1].split("."), rest[2]),
    );
  } else if (
    command === "verify-image" &&
    rest.length > 0 &&
    values.digests &&
    only("digests", "label", "chart", "key") &&
    !values.chart === !values.key
  ) {
    const index = await verifyImage(values.digests, values.label ?? "", rest);
    if (values.chart && values.key)
      await chartPins(values.chart, values.key, index);
    console.log(String(index));
  } else if (
    command === "verify-chart" &&
    rest.length === 1 &&
    values.digests &&
    only("digests")
  )
    console.log(String(await verifyChart(values.digests, rest[0])));
  else if (command === "changeset" && rest.length === 3 && only("none"))
    await changeset(rest[0], rest[1], rest[2], values.none === true);
  else if (
    command === "prepare-release" &&
    rest.length === 0 &&
    (values.version?.length ?? 0) <= 1 &&
    only("version", "prerelease")
  )
    console.log(await prepareRelease(values.version?.[0], values.prerelease));
  else if (command === "deps-report" && rest.length <= 1 && only())
    console.log(await depsReport(rest[0]));
  else if (command === "deps-current" && rest.length <= 1 && only())
    await depsCurrent(rest[0]);
  else throw new Failure(usage);
}

try {
  await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof Failure) console.error(`zeabur-oss-release: ${e.message}`);
  else if (e instanceof $.ShellError)
    console.error(`zeabur-oss-release: ${e.message}\n${e.stderr}`);
  else throw e;
  process.exit(1);
}
