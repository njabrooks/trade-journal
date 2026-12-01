# Mac Mini Setup Guide

This guide covers setting up the trade-journal system on Mac Mini as the primary local-first data server.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│         MAC MINI (Primary - Always On)                      │
│         Tailscale IP: 100.75.22.47                          │
├─────────────────────────────────────────────────────────────┤
│  Local Supabase @ :54322 (source of truth)                  │
│                                                             │
│  Scheduled Jobs (launchd, all times UTC):                   │
│  ├── Supabase start: On login (30s delay for Docker)       │
│  ├── Flex ingestion: 04:00, 06:00, 08:00, 12:00 UTC        │
│  ├── Massive ingestion: 21:30 UTC (4:30 PM ET)             │
│  └── Push to remote: 07:00 UTC                             │
│                                                             │
│  All activity happens here:                                 │
│  ├── Ingestion → Derived computations → User edits         │
│  └── Claude skills → Research uploads                       │
└─────────────────────────────────────────────────────────────┘
                    ▲
                    │ Tailscale (works anywhere)
                    ▼
┌─────────────────────────────────────────────────────────────┐
│                      MACBOOK PRO                            │
├─────────────────────────────────────────────────────────────┤
│  npm run dev → connects to Mac Mini's DB via Tailscale     │
│  Works: home, coffee shop, travel                           │
└─────────────────────────────────────────────────────────────┘
                              │
                              │ Daily backup (07:00 UTC)
                              ▼
┌─────────────────────────────────────────────────────────────┐
│              REMOTE SUPABASE (Backup Only)                  │
├─────────────────────────────────────────────────────────────┤
│  Mirror of local (pushed nightly)                          │
│  Used when: Mac Mini down (disaster recovery)              │
└─────────────────────────────────────────────────────────────┘
```

## Prerequisites

- macOS (Apple Silicon recommended)
- Homebrew installed
- Git access to the repository
- Tailscale account (free) - https://tailscale.com

## Step 1: Install Docker Desktop

1. Download Docker Desktop from https://www.docker.com/products/docker-desktop/
2. Install and launch Docker Desktop
3. Grant required permissions (File Sharing, etc.)
4. Verify installation:

```bash
docker --version
docker info
```

## Step 2: Install PostgreSQL 17 Client Tools

The sync scripts require `psql` and `pg_dump` matching the Supabase server version (17.x):

```bash
brew install postgresql@17
```

Verify the tools are available:

```bash
/opt/homebrew/opt/postgresql@17/bin/psql --version
/opt/homebrew/opt/postgresql@17/bin/pg_dump --version
```

## Step 3: Clone and Setup Project

```bash
cd ~/Projects
git clone <repository-url> trade-journal
cd trade-journal
npm install
```

## Step 4: Configure Environment

Copy `.env.local` from your laptop or create it with these variables:

```bash
# Database - Local Supabase (primary)
DATABASE_URL_POOLER=postgresql://postgres:postgres@127.0.0.1:54322/postgres
DATABASE_URL_DIRECT=postgresql://postgres:postgres@127.0.0.1:54322/postgres

# Database - Remote Supabase (for backup sync)
DATABASE_URL_REMOTE=postgresql://postgres.xxx:password@aws-1-eu-north-1.pooler.supabase.com:6543/postgres

USE_DIRECT_CONNECTION=false

# IBKR Flex API
# One variable per flex_query_configs row. CONFIG_KEY = ID_ + the row UUID
# with hyphens removed, uppercased. List names only:
#   npx tsx scripts/ops/list-flex-token-env-names.ts
# Synthetic example (not a real config): see .env.example
# IBKR_FLEX_TOKEN_ID_0123456789ABCDEF0123456789ABCDEF=<token-for-that-config>
# Legacy fallback, used only when that config has no per-config token and no flex_token value.
IBKR_FLEX_TOKEN=<your-token>
IBKR_FLEX_POSITIONS_QUERY_ID=<query-id>
IBKR_FLEX_TRADES_QUERY_ID=<query-id>
IBKR_FLEX_BASE_URL=https://gdcdyn.interactivebrokers.com/Universal/servlet

# Massive.com
MASSIVE_API_KEY=<api-key>
MASSIVE_API_BASE_URL=https://api.massive.com

# (Add other keys as needed: IBKR Gateway, Perplexity, etc.)
```

## Step 5: Start Local Supabase

```bash
cd ~/Projects/trade-journal
npx supabase start
```

This will:
- Pull required Docker images (first time only)
- Start PostgreSQL, PostgREST, Auth, and other Supabase services
- Database available at `127.0.0.1:54322`

Verify Supabase is running:

```bash
npx supabase status
```

## Step 6: Restore Data from Remote

If this is a fresh setup, restore data from remote Supabase:

```bash
# Dry run first (see what would be restored)
npx tsx scripts/restore-from-remote.ts --dry-run

# Actually restore (requires confirmation)
npx tsx scripts/restore-from-remote.ts --confirm
```

This pulls all data from remote Supabase to your local instance.

## Step 7: Install Scheduled Jobs (launchd)

```bash
./launchd/install.sh
```

This installs four scheduled jobs:

| Job | Schedule (UTC) | Description |
|-----|----------------|-------------|
| `com.trade-journal.supabase-start` | On login (30s delay) | Start Supabase after Docker loads |
| `com.trade-journal.flex-ingestion` | 04:00, 06:00, 08:00, 12:00 | IBKR Flex data ingestion |
| `com.trade-journal.massive-ingestion` | 21:30 (4:30 PM ET) | Massive.com IV/spot data |
| `com.trade-journal.push-to-remote` | 07:00 | Backup local → remote |

Check status:

```bash
./launchd/install.sh --status
```

## Step 8: Install Tailscale

Tailscale creates a private mesh VPN between your devices, allowing the MacBook Pro to connect to Mac Mini's database from anywhere (home, coffee shop, travel).

1. **Download Tailscale Mac app** on Mac Mini:
   - https://tailscale.com/download/mac
   - Or Mac App Store: https://apps.apple.com/app/tailscale/id1475387142

2. **Install and login** - click menu bar icon → Log in

3. **Get Mac Mini's Tailscale IP:**
   ```bash
   tailscale ip -4
   ```
   (Will be something like `100.x.x.x`)

4. **Install Tailscale on MacBook Pro** (same steps)

5. **Configure MacBook Pro's `.env.local`** to use Mac Mini's Tailscale IP:
   ```bash
   DATABASE_URL_POOLER=postgresql://postgres:postgres@100.75.22.47:54322/postgres
   DATABASE_URL_DIRECT=postgresql://postgres:postgres@100.75.22.47:54322/postgres
   NEXT_PUBLIC_SUPABASE_URL_LOCAL=http://100.75.22.47:54321
   SUPABASE_STUDIO_URL=http://100.75.22.47:54323
   ```

6. **Test connection from MacBook Pro:**
   ```bash
   ping 100.75.22.47
   psql "postgresql://postgres:postgres@100.75.22.47:54322/postgres" -c "SELECT 1;"
   ```

**Benefits:**
- Works alongside other VPNs (only routes Tailscale traffic)
- Stable IP that never changes
- Low latency (peer-to-peer when on same network)
- Works from anywhere with internet

## Step 9: Verify Setup

### Test local database connection:

```bash
/opt/homebrew/opt/postgresql@17/bin/psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -c "SELECT COUNT(*) FROM trades;"
```

### Test ingestion manually:

```bash
# Test Flex ingestion
npx tsx scripts/run-flex-ingestion.ts

# Test push to remote (dry run)
npx tsx scripts/push-to-remote.ts --dry-run
```

### Check launchd job logs:

```bash
tail -f logs/flex-ingestion.log
tail -f logs/massive-ingestion.log
tail -f logs/push-to-remote.log
tail -f logs/supabase-start.log
```

## Managing Scheduled Jobs

### Check status
```bash
./launchd/install.sh --status
```

### Remove all jobs
```bash
./launchd/install.sh --remove
```

### Reinstall after updates
```bash
git pull
./launchd/install.sh
```

### Manually trigger a job
```bash
launchctl start com.trade-journal.supabase-start
launchctl start com.trade-journal.flex-ingestion
launchctl start com.trade-journal.massive-ingestion
launchctl start com.trade-journal.push-to-remote
```

## Keep Mac Mini Awake

For scheduled jobs to run reliably, prevent sleep:

1. **System Settings → Energy Saver**:
   - Disable "Put hard disks to sleep when possible"
   - Enable "Prevent automatic sleeping when the display is off"
   - Enable "Wake for network access"

2. Or use `caffeinate` (temporary):
   ```bash
   caffeinate -s  # Prevent sleep while running
   ```

3. Or create a permanent no-sleep setting via `pmset`:
   ```bash
   sudo pmset -c sleep 0       # Never sleep on AC power
   sudo pmset -c displaysleep 0  # Never sleep display on AC
   ```

## Troubleshooting

### Supabase won't start
```bash
# Check Docker is running
docker info

# Restart Supabase
npx supabase stop
npx supabase start
```

### Push/restore fails with connection error
```bash
# Verify local Supabase is running
npx supabase status

# Test connection
/opt/homebrew/opt/postgresql@17/bin/psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -c "SELECT 1;"
```

### Schema mismatch between local and remote
If local has schema changes not on remote, sync the schema:

```bash
# Dump local schema
/opt/homebrew/opt/postgresql@17/bin/pg_dump "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
  --schema-only --clean --if-exists --schema=public \
  > /tmp/schema.sql

# Apply to remote (careful - this drops and recreates!)
/opt/homebrew/opt/postgresql@17/bin/psql "$DATABASE_URL_REMOTE" < /tmp/schema.sql
```

### launchd jobs not running
```bash
# Check if loaded
launchctl list | grep trade-journal

# Reload jobs
./launchd/install.sh --remove
./launchd/install.sh
```

## Working from MacBook Pro

With Tailscale configured, the MacBook Pro connects to Mac Mini's database from anywhere — no configuration changes needed.

**MacBook Pro `.env.local`:**
```bash
DATABASE_URL_POOLER=postgresql://postgres:postgres@100.75.22.47:54322/postgres
DATABASE_URL_DIRECT=postgresql://postgres:postgres@100.75.22.47:54322/postgres
NEXT_PUBLIC_SUPABASE_URL_LOCAL=http://100.75.22.47:54321
SUPABASE_STUDIO_URL=http://100.75.22.47:54323
```

**Workflow:**
1. Ensure Tailscale is connected on both machines
2. `git pull` to get latest code
3. `npm run dev` — connects to Mac Mini's DB via Tailscale
4. Code, test, commit, push

**Access Points from MacBook Pro:**
| Service | URL |
|---------|-----|
| Database | `100.75.22.47:54322` |
| Supabase Studio | http://100.75.22.47:54323 |
| App (on Mac Mini) | http://100.75.22.47:3000 |

## Fallback: Remote Supabase

If Mac Mini is down, switch MacBook Pro to remote Supabase:

1. Edit `.env.local` on MacBook Pro:
   ```bash
   DATABASE_URL_POOLER=postgresql://postgres.xxx:password@aws-1-eu-north-1.pooler.supabase.com:6543/postgres
   DATABASE_URL_DIRECT=postgresql://postgres.xxx:password@aws-1-eu-north-1.pooler.supabase.com:6543/postgres
   ```

2. When Mac Mini is back, restore from remote if needed:
   ```bash
   npx tsx scripts/restore-from-remote.ts --confirm
   ```

## Files Reference

| File | Purpose |
|------|---------|
| `scripts/push-to-remote.ts` | Push local → remote (backup) |
| `scripts/restore-from-remote.ts` | Pull remote → local (disaster recovery) |
| `launchd/install.sh` | Install/manage scheduled jobs |
| `launchd/com.trade-journal.*.plist` | launchd job definitions |
| `.github/workflows/*.yml` | GitHub Actions (disabled, emergency backup only) |
