# socrata-mcp-server - Directory Structure

Generated on: 2026-12-30 03:35:03

```text
socrata-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── socrata-guide/
│       ├── references/
│       │   └── query-syntax.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── explore-open-data.prompt.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── dataset.resource.ts
│   │   │       └── portals.resource.ts
│   │   ├── tools/
│   │   │   ├── definitions/
│   │   │   │   ├── dataframe-describe.tool.ts
│   │   │   │   ├── dataframe-drop.tool.ts
│   │   │   │   ├── dataframe-query.tool.ts
│   │   │   │   ├── find-datasets.tool.ts
│   │   │   │   ├── get-dataset.tool.ts
│   │   │   │   ├── list-portals.tool.ts
│   │   │   │   └── query-dataset.tool.ts
│   │   │   ├── capped-limit.ts
│   │   │   ├── code-echo.ts
│   │   │   └── upstream-text.ts
│   │   ├── asset-type-schema.ts
│   │   ├── dataset-id-schema.ts
│   │   ├── dataset-metadata.ts
│   │   └── portal-entry.ts
│   ├── services/
│   │   ├── socrata/
│   │   │   ├── discovery-result.ts
│   │   │   ├── known-portals.ts
│   │   │   ├── socrata-service.ts
│   │   │   ├── soql-columns.ts
│   │   │   ├── types.ts
│   │   │   ├── upstream-values.ts
│   │   │   └── view-metadata.ts
│   │   └── canvas-accessor.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   ├── server-config.test.ts
│   │   └── startup.test.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── dataset.resource.test.ts
│   │   │       └── portals.resource.test.ts
│   │   └── tools/
│   │       └── definitions/
│   ├── prompts/
│   │   └── explore-open-data.prompt.test.ts
│   ├── resources/
│   ├── scripts/
│   │   └── clean-mcpb.test.ts
│   ├── services/
│   │   ├── socrata-service.test.ts
│   │   ├── soql-captures.ts
│   │   └── soql-columns.test.ts
│   ├── tools/
│   │   ├── annotations.test.ts
│   │   ├── content-text.ts
│   │   ├── dataframe-describe.tool.test.ts
│   │   ├── dataframe-drop.flag.test.ts
│   │   ├── dataframe-drop.tool.test.ts
│   │   ├── dataframe-query.tool.test.ts
│   │   ├── dataset-id-input.test.ts
│   │   ├── find-datasets.tool.test.ts
│   │   ├── get-dataset.tool.test.ts
│   │   ├── limit-schema.test.ts
│   │   ├── list-portals.tool.test.ts
│   │   ├── query-dataset.canvas.test.ts
│   │   ├── query-dataset.tool.test.ts
│   │   ├── read-code-echo.ts
│   │   ├── security.test.ts
│   │   ├── upstream-errors.test.ts
│   │   └── upstream-text.test.ts
│   └── linear-cost.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
