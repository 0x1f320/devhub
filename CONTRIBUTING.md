# Contributing to DevHub

Write documentation, comments, commit messages, pull request descriptions and release notes in English.

Use English Conventional Commits titles for commits and pull requests (for example, `chore: initial commit` or `feat(worker): report available slots`). The required `Validate PR title` check accepts the types `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style` and `test`. GitHub uses the pull request title as the default merge or squash commit title.

## Branches and pull requests

- Use `dev` as the default branch. Branch from it for development.
- Submit updates to every existing branch through a pull request. Repository rules apply to topic branches and administrators as well.
- Publish the first revision of a topic branch as a new ref. To revise an already published topic branch, publish a fresh branch and open a pull request into the original branch.
- Use **Squash and merge** for pull requests targeting `dev`. Use **Create a merge commit** for pull requests targeting `main`.
- Promote a tested version by opening a pull request from `dev` into `main`.
- Describe the purpose of the change and the checks you ran in the pull request.

## Releases

After Windows and macOS verification succeeds, semantic-release reads the Conventional Commits since the previous release. A `fix` or `perf` change increments the patch version, a `feat` change increments the minor version, and a breaking change increments the major version. Mark a breaking change with `!` before the colon in the commit header or a `BREAKING CHANGE:` footer. The bootstrap commit `chore: initial commit` triggers the first release. Routine chores and documentation changes alone do not trigger a release.

The `dev` branch publishes GitHub prereleases such as `v1.0.0-dev.1`. A promotion to `main` publishes the stable version, such as `v1.0.0`. Git tags are the source of release versions. Keep the private package manifest version independent of release numbers. Release automation writes Git tags, channel metadata in Git notes, and GitHub release notes.
