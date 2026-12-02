# Portfolio snapshots on the Home Hub

Issue #132. The Home Hub refreshes the daily NAV inputs used by Trade Journal and
Pull portfolio. This follows the separate IBKR Flex migration.

## Sources and timing

`com.trade-journal.portfolio-snapshots` starts at login and checks every 15 minutes.
It refreshes HyperLiquid, Coinbase Prime, both Kraken accounts, Deribit and each
configured Solana wallet when their last successful capture is at least four hours
old. A failed account is retried on the next check while successful accounts wait
until due. Property and the FTX claim use their configured book values once daily
after 06:00 Europe/London. Property's USD value uses a fetched GBP/USD rate; a failed
FX fetch fails the run rather than inventing a rate.

These APIs return current balances. A later run cannot reconstruct an exchange's
missing historical balances. It writes today's UTC snapshot and refreshes it during
the day. Flex continues to use its own statement-date policy and daily checkpoint.

## What counts as fresh

Each successful source process writes an `ingestion_runs` record with
`job_type='snapshot_capture'`, the account, source-fetch start time, snapshot date
and whether NAV is zero. It writes this only after ingestion and portfolio
calculations complete. Recomputing a NAV alone does not establish source freshness.
The runner also records `snapshot_attempt` before each source process; an interrupted
or failed newer attempt prevents an older success from concealing partial updates.

Live captures become stale after six hours. Book values must have the expected
daily snapshot (yesterday before 06:00 London, today afterward) and capture evidence
no older than 48 hours. IBKR follows its expected NYSE statement date, with missing
reports pending until 16:00 London. Unsupported sources are unverified.

An empty wallet still gets an explicit zero NAV and successful capture evidence.
Empty cash results clear that source's same-day cash rows. Pull portfolio filters
positions and cash to each account's NAV date, so yesterday's holdings cannot
reappear under a checked-zero account.

Pull portfolio's JSON adds `sourceFreshness` with `checkedAt`, `complete` and
per-account source, snapshot date, capture time, state and reason. Existing fields
remain available. Human output prints those account dates and freshness states.
An account may have a current calendar date but an overdue intraday capture.
Freshness describes when the source was captured, not whether every token has a
USD valuation. Existing unpriced Coinbase and Solana rows remain visible with null
values; this migration does not assign them prices or assume they are worthless.
Their valuation review is tracked in [issue #133](https://github.com/njabrooks/trade-journal/issues/133).

## Operation and recovery

The wrapper prevents overlapping local runs and limits the full cycle to 45 minutes.
Each source has a four-minute timeout. Children share a process group so a stopped
wrapper cannot leave an unlocked ingestion running. Logs are in
`logs/portfolio-snapshots.log`; outcomes also go to `logs/cron-status.tsv`.
Stale/unverified data or a timeout triggers at most one desktop notification per
London day. A restart checks immediately and resumes accounts that are due.

```bash
# Normal check: skips current accounts.
bash scripts/cron/portfolio-snapshots.sh
# Refresh every configured non-IBKR snapshot source now.
bash scripts/cron/portfolio-snapshots.sh --force
# Refresh one source, retaining the wrapper's overlap protection.
bash scripts/cron/portfolio-snapshots.sh --source 'Kraken NICK' --force
# Read-only health check from the repository root.
node --env-file=.env.local --import tsx scripts/check-portfolio-snapshot-health.ts
```

The six GitHub ingestion workflows are manual-only backups. Do not dispatch them
while a local ingestion is running: the local lock does not span machines. Disable
the local launchd job first if using cloud recovery for an extended outage.

`Portfolio Snapshot Health` checks the remote database independently every four
hours at :47 UTC. It needs only the database secret and fails on stale/unverified
accounts or an empty account list. Review GitHub notification settings if alerts
are needed outside the Home Hub. GitHub schedule delays can also delay this warning.

## Historical manual snapshots and accounting

The missing 1 December 2026 property and FTX snapshots can be restored with the
unchanged book values and that date's stored GBP/USD rate:

```bash
node --env-file=.env.local --import tsx scripts/ingest-manual-snapshots.ts --date 2026-12-01
```

Historical repair refuses a missing dated FX rate and does not mark today's data
fresh. It is suitable for these fixed book values only after checking the surrounding
dates. It does not backfill historical exchange balances.

The event-based accounting balances, NAV and tax calculations remain a separate
manual workflow using Koinly and IBKR transaction data. This routine does not run
that accounting catch-up.
