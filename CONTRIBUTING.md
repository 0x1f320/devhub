# Contributing to DevHub

Write documentation, comments, commit messages, pull request descriptions and release notes in English.

## Branches and pull requests

- Use `dev` as the default branch. Branch from it for development.
- Submit updates to every existing branch through a pull request. Repository rules apply to topic branches and administrators as well.
- Publish the first revision of a topic branch as a new ref. To revise an already published topic branch, publish a fresh branch and open a pull request into the original branch.
- Use **Squash and merge** for pull requests targeting `dev`. Use **Create a merge commit** for pull requests targeting `main`.
- Promote a tested version by opening a pull request from `dev` into `main`.
- Describe the purpose of the change and the checks you ran in the pull request.

## Releases

GitHub Actions verifies the project on Windows and macOS. A successful push build on `dev` publishes a GitHub prerelease tagged `vX.Y.Z-dev.N`, where `X.Y.Z` comes from `package.json` and `N` is the workflow run number. A successful push build on `main` publishes a stable GitHub release tagged `vX.Y.Z`. Each tag identifies the commit tested by that workflow run.

Before promoting a new stable version, update the version in `package.json` and `package-lock.json` through a development pull request. GitHub provides source archives for each tag. Release automation only writes tags and releases.
