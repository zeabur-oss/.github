# AGENTS.md

The shared CI and release workflows and the Renovate preset of every zeabur-oss repository ([README.md](README.md)).

## Layout

```
.github/workflows/         the shared workflows, and this repository's own Lint
actions/                   the CI setup, bot pull request and release actions
release/, checks/          @zeabur-oss/release
scripts/ci/<job>.sh        the lint job of Lint
```

## Checks

Run every job before you commit, in the dev shell (`nix develop`):

```sh
scripts/ci/lint.sh     # jactionlint, shellcheck, nixfmt
```

The dev shell installs a pre-commit hook that runs the format check (`scripts/ci/lint.sh fmt`).

Commits follow [CONTRIBUTING.md](CONTRIBUTING.md).
