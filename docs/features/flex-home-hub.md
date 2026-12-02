# Flex capture on the Home Hub

Daily Flex polling runs through `scripts/cron/flex-ingestion.sh`, scheduled by
`launchd/com.trade-journal.flex-ingestion.plist`. GitHub Flex ingestion is a manual
backup; its independent scheduled daily-health check remains enabled.

The job wakes every 15 minutes. From 04:00 Europe/London it requests any reports
still needed for the previous NYSE session. Weekends and full-day exchange holidays
reuse the same target date, so a report already captured is not requested again.
The freshness deadline is 16:00 London. Missing reports or failed processing cause
one desktop notification per London day after that deadline. Polling continues
after the deadline to recover automatically from late publication or sleep.

Position reports must contain the expected statement date for every account
represented, including cash-only child accounts. An older report is not imported.
Trades are requested after the corresponding fresh position report has been
imported. An empty trade report has no transaction date to inspect; its capture
is gated by the account's dated position report and a successful generation request.

Reports and atomic checkpoints live in ignored `logs/flex-captures/<statement-date>/`.
The checkpoint records when this job first observed each report, not IBKR's exact
publication time. Those timestamps can reveal the publication window over time.
Downloaded CSVs are retained for recovery and inspection. A failed import reuses
its saved report. A failed event bridge or price update retries that step without
repeating successful imports. A changed query configuration invalidates its capture.

The wrapper and capture process share an OS advisory lock for the entire pipeline.
The capture retains it if the wrapper crashes; the OS releases it when the capture
processes exit. A 45-minute timeout terminates the whole process group.
Outcomes are recorded in `logs/cron-status.tsv` and details in
`logs/flex-ingestion.log`. The job does not pull Git or change branches while running.

## Operations

Install only this job, without reloading the other jobs:

```bash
cp launchd/com.trade-journal.flex-ingestion.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.trade-journal.flex-ingestion.plist
```

Check immediately, using the same locking and checkpoints as the schedule:

```bash
bash scripts/cron/flex-ingestion.sh --force
```

Inspect the current target's checkpoints without fetching or importing:

```bash
node --env-file=.env.local --import tsx scripts/run-flex-local.ts --status
```

Pause the local job before running the GitHub manual backup. They share the remote
database but cannot share a host-level lock or API pacing queue. Afterwards, the
local job can resume; existing import writers deduplicate their records.

```bash
launchctl bootout gui/$UID/com.trade-journal.flex-ingestion
```

The full accounting refresh remains separate: transaction imports from Koinly and
IBKR feed the accounting calculation engine. Capturing daily Flex portfolio
snapshots does not refresh the event-derived accounting balances or NAV.
