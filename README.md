# novexco-sync

Private connector that keeps Shopify in step with Novexco (stock first; cost and
product import once Novexco provides those feeds). Dry-run by default: it shows
proposed changes and writes nothing until approved.

- What works and what doesn't yet: see [STATUS.md](STATUS.md).
- Settings names: see [.env.example](.env.example). Real values live only in the
  hosting provider's secret settings, never in this repository.
- Setup steps (Shopify app, hosting, first test): see [SETUP.md](SETUP.md).
- Run the tests: `npm install` then `npm test` (Node 20+).
