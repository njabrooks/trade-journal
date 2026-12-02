#!/usr/bin/env bash
# Portfolio refresh: single process group, automatic lock release, bounded runtime.
set -euo pipefail
TJ_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
mkdir -p "$TJ_ROOT/logs"
cd "$TJ_ROOT"
exec python3 - "$TJ_ROOT" "$@" <<'PY'
import datetime, fcntl, os, pathlib, signal, subprocess, sys
from zoneinfo import ZoneInfo

root = pathlib.Path(sys.argv[1])
logs = root / 'logs'
with (logs / '.portfolio-snapshots.lock').open('a+') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('Portfolio capture already running; skipping overlapping invocation.')
        sys.exit(0)
    # Advisory locking is released by the OS on exit/crash; the file can remain.
    lock.seek(0); lock.truncate(); lock.write(str(os.getpid())); lock.flush()
    with (logs / 'portfolio-snapshots.log').open('a') as output:
        now = datetime.datetime.now(ZoneInfo('Europe/London'))
        output.write(f'\n[{now.isoformat()}] Portfolio capture start\n'); output.flush()
        command = [os.environ.get('TJ_SNAPSHOT_NODE_BIN', '/opt/homebrew/bin/node'), '--env-file=.env.local', '--import', 'tsx',
                   'scripts/run-portfolio-snapshots.ts', *sys.argv[2:]]
        child = subprocess.Popen(command, cwd=root, stdout=output, stderr=output,
                                 start_new_session=True, pass_fds=(lock.fileno(),))
        def interrupted(signum, frame):
            raise KeyboardInterrupt
        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGINT, interrupted)
        try:
            code = child.wait(timeout=int(os.environ.get('TJ_SNAPSHOT_TIMEOUT_SECONDS', '2700')))
        except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
            code = 124 if isinstance(error, subprocess.TimeoutExpired) else 143
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            # Kill any descendants still alive even if their parent exited first.
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
        # Reap orphan descendants if the Node parent itself failed or was killed.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        now = datetime.datetime.now(ZoneInfo('Europe/London'))
        output.write(f'[{now.isoformat()}] Portfolio capture exit {code}\n')
    with (logs / 'cron-status.tsv').open('a') as status:
        utc = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        status.write(f'{utc}\tportfolio-snapshots\t{code}\n')
    # Alert once per London day for stale data or a pipeline timeout.
    marker = logs / f'.snapshot-alert-{now:%Y-%m-%d}'
    if code in (2, 124) and not marker.exists() and os.environ.get('TJ_SNAPSHOT_NOTIFY', '1') != '0':
        notification = subprocess.run(['/usr/bin/osascript', '-e',
            'display notification "Portfolio snapshot data is still missing or processing failed. See Trade Journal logs/portfolio-snapshots.log." with title "Trade Journal: Portfolio capture"'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if notification.returncode == 0:
            marker.touch()
        else:
            with (logs / 'portfolio-snapshots.log').open('a') as output:
                output.write('Desktop notification failed; cron status retains the failure.\n')
    sys.exit(code)
PY
