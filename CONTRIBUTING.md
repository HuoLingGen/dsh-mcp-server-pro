# Contributing

Thank you for helping improve dsh-mcp-server.

## Before opening a pull request

1. Open an issue first for substantial changes so the direction can be discussed.
2. Keep changes focused and explain the user-visible impact.
3. Do not include secrets, private data, credentials, or files from a user's local DSH profile.
4. Add or update tests and documentation when behavior changes.
5. Run the checks below before submitting.

## Local checks

~~~bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
npm pack --dry-run
~~~

## Contributor License Agreement

All contributors must agree to CONTRIBUTOR_LICENSE_AGREEMENT.md before their contributions can be accepted.

For each pull request, add a comment with this statement:

> I have read the dsh-mcp-server Contributor License Agreement and agree to its terms. I certify that I am authorized to grant the licenses for this contribution.

If you contribute on behalf of an employer or organization, identify that entity and confirm that it has authorized the contribution and agrees to the CLA. Do not submit employer-owned code until you have that authorization.

The project currently records acceptance through an explicit pull-request comment. This is a maintainer-reviewed process, not an automated CLA bot.

## Contribution style

- Follow the existing TypeScript and project formatting conventions.
- Prefer small, reviewable pull requests.
- Explain compatibility and migration implications for changes to public configuration, environment variables, package metadata, or the MCP interface.
- Do not silently change OAuth, authentication, authorization, or token-handling behavior.