# Project documentation

## Structure

```text
docs/
├── decision/
│   ├── 0001-use-pnpm-workspace.md
│   ├── 0002-use-oxlint-oxfmt-and-husky.md
│   ├── 0003-use-root-playwright-tests.md
│   ├── 0004-use-tsup-bundler-with-bundler-resolution.md
│   ├── 0005-use-drizzle-postgres-schema-with-sql-migrations.md
│   ├── 0006-use-seeded-mock-data-generator.md
│   ├── 0007-use-csv-import-in-db-package.md
│   ├── 0008-use-composite-foreign-keys-for-outlet-item-pairing.md
│   ├── 0009-kitchen-mcp-tool-design.md
│   ├── 0010-store-waste-photos-on-a-vps-volume.md
│   ├── 0011-impact-mcp-approval-boundary-and-co2e-method.md
│   ├── 0012-kitchen-copilot-runtime-boundary.md
│   ├── 0013-self-host-anvia-lens.md
│   ├── 0014-waste-logging-confirmation-gate.md
│   ├── 0015-copilot-data-answers-and-charts.md
│   ├── 0016-copilot-evals.md
│   ├── 0017-nightly-pipeline-on-bullmq.md
│   ├── 0018-analyze-step-finds-and-explains-waste-spikes.md
│   ├── 0019-forecast-step-baseline-and-llm-adjustment.md
│   ├── 0020-recommend-step-and-approval-gate.md
│   ├── 0021-rag-knowledge-store-and-search-tool.md
│   └── 0022-report-step-verification-and-telegram-delivery.md
├── product/
│   └── 0001-product-direction.md
└── README.md
```

- `decision/`: technical and architectural decisions, their reasoning, and consequences.
- `product/`: product decisions and supporting notes.

The format rules and index are in `AGENTS.md`.
