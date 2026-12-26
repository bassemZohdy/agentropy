# Contributing to Agentropy

Agentropy is **pre-1.0**: the runtime, its stores and its providers are implemented and released as 0.x, and the public API can still change between minor versions. Please coordinate significant changes through a design issue before adding runtime code.

## License and DCO

Agentropy is licensed under the [Apache License 2.0](LICENSE). Contributions are accepted under the same license. Every contributed commit must include a Developer Certificate of Origin 1.1 sign-off line:

```text
Signed-off-by: Your Name <you@example.com>
```

Use `git commit -s` to add this line. Use your genuine name and a contact address you control. A sign-off records the contributor's certification; it is not an authorization token or a substitute for code review.

DCO text and explanation: https://developercertificate.org/

## Before opening a pull request

- Review [requirements](docs/requirements.md), [architecture](docs/architecture.md), [ADRs](docs/adr/README.md) and the [execution plan](docs/plans/PROJECT.md).
- Keep different projects independent; Agentropy does not import unrelated workflow engines or other demonstration applications as core dependencies.
- A runtime/capability/communication change requires a corresponding specification revision, clear failure semantics, tenant/authorization analysis and conformance tests.
- Mandatory audit, task durability and isolation policies cannot be bypassed for convenience.
- Avoid committing secrets, credentials, user content or production data.

## Test and formatting policy

Run `pnpm check` before opening a pull request, on Node.js 24 or newer with the pnpm version that `package.json` pins ([ADR-0016](docs/adr/0016-implementation-language.md)). It runs lint, typecheck (the packages and their tests), the tests, the format check, and the checks of the generated files (API index, Claude directory edition). The tests run offline and cover the contracts, their failure semantics and recovery, including worker processes that crash or compete. The files they create are in one temporary folder, which is removed at the end; `AGENTROPY_KEEP_TEST_FILES=1` keeps it and prints where it is. What the tests do not cover is stated in the [compatibility matrix](docs/compatibility.md). [CI](.github/workflows/ci.yml) runs the same checks, repeats the tests on the oldest and newest supported Node.js, and adds the suites that need a server: PostgreSQL (also through a connection pooler, `node scripts/pooler-test.mjs`), Conductor, the host image and a Kubernetes cluster. CI also runs `pnpm exec vitest run --coverage`, which fails when statement, branch, function or line coverage of `packages/*/src` drops under the thresholds in `vitest.config.ts` (TASK-047; they sit about 1.5 points under the measured baseline, so raise them when it rises). Pull requests must also satisfy the backlog lint (`.todo/todo-lint.sh`) and the [DCO workflow](.github/workflows/dco.yml).

## Backlog workflow

[TODO.md](TODO.md) is the live task tree (the [todo-skills](https://github.com/bassemZohdy/todo-skills) format, checked by `.todo/todo-lint.sh`) and [CHANGELOG.md](CHANGELOG.md) records verified roots. Do not rewrite the task structure or mark unimplemented work complete as part of an unrelated contribution; a task is done when its `Done when:` command passes.

## Review and releases

Maintainers review functionality, security, DCO, licensing and compatibility. A maintainer releases by pushing a version tag, and the [release workflow](docs/release.md#release-workflow-task-0431) publishes the packages and the host image. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in public issues.
