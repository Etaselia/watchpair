# Contributing to WatchPair

The active desktop, coordinator and relay live under `v2/`. Follow the [build guide](v2/README.md) to set up Qt, libmpv, libtorrent and the other native dependencies for your platform. Node.js 24 and Python 3 are used for coordinator and tooling tests.

## Before opening a pull request

Install coordinator dependencies and run its tests and the release-tool tests from the repository root.

```sh
npm ci --prefix v2/coordinator
npm test --prefix v2/coordinator
python -m unittest discover -s v2/scripts -p 'test_*.py'
```

For changes to the desktop, run the native suite on the affected platforms using the [verification commands](v2/README.md#verify). GitHub checks the native Windows and Linux builds, the coordinator tests and runtime dependencies, the coordinator container, and committed secrets.

If you use the tracked Git hooks, run `npm run hooks:install` once. The commit hook checks the staged diff, and the push hook runs the coordinator test suite when present in the checkout.

## Commits and releases

Use Conventional Commit subjects for pull requests, such as `fix: preserve the selected subtitle` or `feat: improve queue navigation`. Changes enter `main` through squash-merged pull requests after the required checks pass.

The production VPS builds and deploys a `main` revision after its push CI passes. See the [VPS rollout guide](v2/deploy/VPS-ROLLOUT.md#automatic-coordinator-and-relay-deployment) for checks, rollback, and operator controls. Desktop releases follow the [signed distribution procedure](v2/DISTRIBUTION.md). Keep release signing keys and production environment settings outside the repository.
