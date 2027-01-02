#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sales_watcher.py — مراقب النور الموحد (المبيعات + الكاش فلو + المخزون)
يتابع ملفات الإكسيل الخاصة بالمبيعات والمخزون والفواتير كل 20 ثانية:
1. شيت تحصيل.xlsm
2. فواتير اليوم.xlsx
3. تقارير ارصدة المخازن.xlsx
4. تقرير حركة الاصناف تفصيلي.xlsx
5. اخر فاتورة لعميل.xlsx

الميزات الدفاعية:
- متوافق 100% مع pythonw.exe (التعامل الآمن مع sys.stdout = None).
- Win32 Named Mutex لمنع ازدواجية التشغيل.
- كتابة نبضات حية (Heartbeat) دورياً للتحقق من نشاطه.
- فصل مسار تحديث المبيعات عن المخزون حتى لا يؤدي تعليق المبيعات لتأخير المخزون.
- نشر موحد فوري إلى gh-pages (< 1 ثانية) عبر fast tree-commit.
- بناء تلقائي للواجهة (frontend auto-build, added 2027-01-02): لو كود الواجهة
  (src/ أو index.html أو vite.config.spa.ts أو package.json) بقى أحدث من
  dist/index.html، المراقب يشغّل `npm run build` بنفسه مرة واحدة لكل تغيير
  (علامة __frontend_build_attempt_src_mtime__ في .last_mtimes.json تمنع تكرار
  المحاولة لو فشلت) وبعدين ينشر. النشر يرفع dist وكود الإصلاحات مع البيانات،
  لأن gh-pages بيتنشر من شجرة HEAD:dist الملتزمة. لا تحذف هذا السلوك ولا
  تبنِ يدويًا؛ أي تعديل واجهة يتبنى ويتنشر تلقائيًا خلال دورة واحدة.
"""

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
from datetime import datetime

if sys.stdout is not None:
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

if sys.stderr is not None:
    try:
        sys.stderr.reconfigure(encoding='utf-8')
    except Exception:
        pass

CREATE_NO_WINDOW = 0x08000000

REPO_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(REPO_DIR, 'watcher.log')
MTIMES_FILE = os.path.join(REPO_DIR, '.last_mtimes.json')
EOD_STATE_FILE = os.path.join(REPO_DIR, '.watcher_eod_state.json')
HEARTBEAT_FILE = os.path.join(REPO_DIR, '.watcher_heartbeat')
HEARTBEAT_INTERVAL_SECONDS = 15
TREASURY_DATA_URL = 'https://cowshedelnour-glitch.github.io/treasury-dashboard/data.json'
TREASURY_CHECK_INTERVAL_SECONDS = 60
_last_treasury_check_ts = 0.0
HEARTBEAT_MAX_STALL_SECONDS = 360  # Covers 240s PDF send / 180s morning send / slow syncs; still lets supervisor revive true hangs.
EOD_QUIET_SECONDS = 5 * 60  # 5 minutes without changes before sending EOD PDFs
PDF_DAILY_SCRIPT = os.path.join(REPO_DIR, 'scripts', 'send_daily_pdfs.ts')
SYNC_SCRIPT = os.path.join(REPO_DIR, 'scripts', 'sync_reports.ts')
INV_EXTRACT_SCRIPT = os.path.join(REPO_DIR, 'scripts', 'extract_inventory.py')
# Telegram alerts summary (watcher only — see run_alerts_summary_step).
# The bot token + Chat IDs live here, NOT in the phone browser vault: the
# Python watcher cannot read the encrypted browser vault. This file is
# gitignored — never commit a real token (see watcher_telegram.example.json).
TELEGRAM_CONFIG_FILE = os.path.join(REPO_DIR, 'watcher_telegram.json')
TELEGRAM_SENT_LOG_FILE = os.path.join(REPO_DIR, '.telegram_alerts_sent.json')
ALERTS_COMPUTE_SCRIPT = os.path.join(
    REPO_DIR, 'scripts', 'compute_alerts_for_watcher.ts')

SALES_WATCHED_FILES = [
    r'D:\Mostafa Ibrahim\شيت تحصيل.xlsm',
    r'D:\Mostafa Ibrahim\بيان اسعار فواتير اليوم\فواتير اليوم.xlsx',
    r'D:\Mostafa Ibrahim\التقارير اليومية\اجمالي عملاء حالي.xlsx',
    r'D:\Mostafa Ibrahim\التقارير اليومية\اجمالي عملاء سابق.xlsx',
    r'D:\Mostafa Ibrahim\جرد يومي\تقارير  ارصدة المخازن.xlsx',
    r'D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي .xlsx',
    r'D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي.xlsx',
]

INVENTORY_DIRS = [
    (r'D:\Mostafa Ibrahim\جرد يومي', ['ارصدة', 'المخازن'], r'D:\Mostafa Ibrahim\جرد يومي\تقارير  ارصدة المخازن.xlsx'),
    (r'D:\Mostafa Ibrahim\آخر فاتورة للعميل_files', ['فاتورة'], r'D:\Mostafa Ibrahim\آخر فاتورة للعميل_files\اخر فاتورة لعميل.xlsx'),
    (r'D:\Mostafa Ibrahim\جرد يومي', ['حركة', 'تفصيلي'], r'D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي .xlsx'),
]

_MUTEX_HANDLE = None
_SELF_PATH = os.path.abspath(__file__)
_SELF_MTIME = os.path.getmtime(_SELF_PATH) if os.path.exists(_SELF_PATH) else 0.0


def acquire_single_instance_lock():
    global _MUTEX_HANDLE
    if os.name == 'nt':
        try:
            import ctypes
            kernel32 = ctypes.windll.kernel32
            mutex = kernel32.CreateMutexW(None, False, "Local\\SalesReportWatcherMutex_Nour")
            if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
                return False
            _MUTEX_HANDLE = mutex
            return True
        except Exception as e:
            log(f"Warning acquiring mutex: {e}")
            return True
    return True


def release_single_instance_lock():
    global _MUTEX_HANDLE
    if os.name == 'nt' and _MUTEX_HANDLE:
        try:
            import ctypes
            ctypes.windll.kernel32.CloseHandle(_MUTEX_HANDLE)
        except Exception:
            pass
        _MUTEX_HANDLE = None


def restart_if_code_updated():
    try:
        cur_mtime = os.path.getmtime(_SELF_PATH)
    except Exception:
        return
    if abs(cur_mtime - _SELF_MTIME) <= 0.01:
        return
    try:
        import py_compile
        time.sleep(0.3)
        py_compile.compile(_SELF_PATH, doraise=True)
    except Exception as e:
        log(f"Skipping self-restart; updated script failed syntax check: {e}")
        return
    log("sales_watcher.py updated on disk; restarting daemon with latest code...")
    release_single_instance_lock()
    flags = (CREATE_NO_WINDOW | 0x00000008) if os.name == 'nt' else 0
    subprocess.Popen(
        [sys.executable, _SELF_PATH],
        cwd=REPO_DIR,
        creationflags=flags,
        close_fds=True,
    )
    sys.exit(0)


def log(msg):
    timestamp = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    line = f'[{timestamp}] {msg}'
    if sys.stdout is not None:
        try:
            print(line)
        except Exception:
            pass
    try:
        with open(LOG_FILE, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except Exception:
        pass


_last_progress_ts = time.time()
_heartbeat_thread_started = False


def _write_heartbeat_file():
    tmp_path = f"{HEARTBEAT_FILE}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            f.write(f"{time.time()}|{os.getpid()}|{_SELF_MTIME}")
        os.replace(tmp_path, HEARTBEAT_FILE)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except Exception:
            pass


def update_heartbeat(mark_progress=True):
    global _last_progress_ts
    if mark_progress:
        _last_progress_ts = time.time()
    _write_heartbeat_file()


def _heartbeat_loop():
    while True:
        time.sleep(HEARTBEAT_INTERVAL_SECONDS)
        if (time.time() - _last_progress_ts) < HEARTBEAT_MAX_STALL_SECONDS:
            _write_heartbeat_file()


def start_heartbeat_thread():
    global _heartbeat_thread_started
    if _heartbeat_thread_started:
        return
    _heartbeat_thread_started = True
    t = threading.Thread(target=_heartbeat_loop, name="watcher-heartbeat", daemon=True)
    t.start()


def clean_stale_git_locks():
    try:
        git_dir = os.path.join(REPO_DIR, '.git')
        git_lock = os.path.join(git_dir, 'index.lock')
        if os.path.exists(git_lock):
            mtime = os.path.getmtime(git_lock)
            if time.time() - mtime > 60:
                os.remove(git_lock)
                log("Cleaned up stale git index.lock")

        for rebase_dir in ('rebase-merge', 'rebase-apply'):
            if os.path.exists(os.path.join(git_dir, rebase_dir)):
                log(f"Stale {rebase_dir} detected; aborting incomplete rebase...")
                subprocess.run(['git', 'rebase', '--abort'], cwd=REPO_DIR, capture_output=True, creationflags=CREATE_NO_WINDOW)

        index_path = os.path.join(git_dir, 'index')
        if os.path.exists(index_path):
            try:
                with open(index_path, 'rb') as f:
                    header = f.read(4)
                if header != b'DIRC' or os.path.getsize(index_path) < 12:
                    log("Corrupted git index detected (bad signature). Auto-repairing...")
                    os.remove(index_path)
                    subprocess.run(['git', 'reset'], cwd=REPO_DIR, capture_output=True, creationflags=CREATE_NO_WINDOW)
            except Exception as ie:
                log(f"Warning checking git index: {ie}")
    except Exception as e:
        log(f"Warning cleaning git lock: {e}")


def find_latest_file(directory, keywords, default_path=None):
    candidates = []
    if os.path.exists(directory):
        try:
            for fname in os.listdir(directory):
                if fname.startswith('~$') or not fname.lower().endswith(('.xlsx', '.xlsm', '.xls')):
                    continue
                if all(kw in fname for kw in keywords):
                    candidates.append(os.path.join(directory, fname))
        except Exception:
            pass
    if default_path and os.path.exists(default_path) and default_path not in candidates:
        candidates.append(default_path)
    if not candidates:
        return default_path if (default_path and os.path.exists(default_path)) else None
    return max(candidates, key=lambda p: os.path.getmtime(p))


def get_mtimes_for_paths(paths):
    mtimes = {}
    for f in paths:
        if f and os.path.exists(f):
            try:
                mtimes[f] = os.path.getmtime(f)
            except Exception as e:
                log(f"Warning getting mtime for {f}: {e}")
    return mtimes


def wait_for_files_settled(paths, debounce_seconds=2.0):
    """Waits until modified watched files settle for debounce_seconds before launching extractors."""
    deadline = time.time() + 6.0
    while time.time() < deadline:
        newest_age = None
        for f in paths:
            if f and os.path.exists(f):
                try:
                    age = time.time() - os.path.getmtime(f)
                    if newest_age is None or age < newest_age:
                        newest_age = age
                except Exception:
                    pass
        if newest_age is None or newest_age >= debounce_seconds:
            return
        time.sleep(min(0.4, debounce_seconds - newest_age + 0.05))


def get_inventory_watched_files():
    return [find_latest_file(d, kw, default_p) for d, kw, default_p in INVENTORY_DIRS]


def parse_sync_meta(sync_out):
    """Extracts SYNC_META JSON emitted by scripts/sync_reports.ts."""
    if not sync_out:
        return {}
    for line in reversed(sync_out.splitlines()):
        marker = "SYNC_META "
        if marker in line:
            try:
                return json.loads(line.split(marker, 1)[1].strip())
            except Exception:
                pass
    return {}


def sync_sales_and_cashflow():
    npx_cmd = 'npx.cmd' if os.name == 'nt' else 'npx'
    cf_script = os.path.join(REPO_DIR, 'scripts', 'extract_cashflow.py')

    sync_proc = subprocess.Popen(
        [npx_cmd, 'tsx', SYNC_SCRIPT],
        cwd=REPO_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        shell=(os.name == 'nt'),
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
    )

    cf_proc = None
    if os.path.exists(cf_script):
        cf_proc = subprocess.Popen(
            [sys.executable or 'python', cf_script],
            cwd=REPO_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding='utf-8',
            creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )

    sync_out, sync_err = sync_proc.communicate(timeout=120)
    cf_out, _ = (cf_proc.communicate(timeout=60) if cf_proc else ("", ""))

    if sync_proc.returncode != 0:
        log(f"Sync ERROR: {sync_err or sync_out}")
        return False, False, {}

    log(f"Sync completed successfully. Output:\n{sync_out.strip()}")
    if cf_out:
        log(f"Cash flow extraction output:\n{cf_out.strip()}")

    if "تعليق المزامنة المؤقت" in sync_out:
        log("Sales sync paused due to date mismatch between files. Waiting for sales files to synchronize...")
        return True, True, {}  # paused=True

    sync_meta = parse_sync_meta(sync_out)

    try:
        seed_script = os.path.join(REPO_DIR, 'scripts', 'seed_remote_cashflow.ts')
        if os.path.exists(seed_script):
            log("Syncing live cash flow to Firestore...")
            subprocess.run(
                [npx_cmd, 'tsx', seed_script],
                cwd=REPO_DIR,
                capture_output=True,
                shell=(os.name == 'nt'),
                creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
                timeout=60,
            )
    except Exception as cfe:
        log(f"Cash flow extraction warning: {cfe}")

    return True, False, sync_meta


def sync_inventory(force=False):
    if not os.path.exists(INV_EXTRACT_SCRIPT):
        log(f"Warning: {INV_EXTRACT_SCRIPT} not found.")
        return False
    cmd = [sys.executable or 'python', INV_EXTRACT_SCRIPT]
    if force:
        cmd.append('--force')
    res = subprocess.run(
        cmd,
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        encoding='utf-8',
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        timeout=120,
    )
    if res.returncode != 0:
        log(f"Inventory extract ERROR: {res.stderr or res.stdout}")
        return False
    if res.stdout and res.stdout.strip():
        log(res.stdout.strip())
    split_script = os.path.join(REPO_DIR, 'scripts', 'generate_split_data.ts')
    if os.path.exists(split_script):
        try:
            subprocess.run(
                ['npx.cmd' if os.name == 'nt' else 'npx', 'tsx', split_script],
                cwd=REPO_DIR,
                capture_output=True,
                text=True,
                encoding='utf-8',
                creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
                timeout=60,
            )
        except Exception as se:
            log(f"Split data warning after inventory extract: {se}")
    return True


def push_data_to_github():
    os.makedirs(os.path.join(REPO_DIR, 'dist'), exist_ok=True)
    json_files = ['sales_data.json', 'cashflow_data.json', 'cashflow_config.json', 'inventory_data.json']
    for json_name in json_files:
        p_file = os.path.join(REPO_DIR, 'public', json_name)
        d_file = os.path.join(REPO_DIR, 'dist', json_name)
        if os.path.exists(p_file):
            try:
                shutil.copyfile(p_file, d_file)
            except Exception:
                pass

    p_data_dir = os.path.join(REPO_DIR, 'public', 'data')
    d_data_dir = os.path.join(REPO_DIR, 'dist', 'data')
    if os.path.exists(p_data_dir):
        try:
            shutil.copytree(p_data_dir, d_data_dir, dirs_exist_ok=True)
        except Exception:
            pass

    log("Syncing with GitHub repository...")
    stage_targets = []
    for json_name in json_files:
        for folder in ('public', 'dist'):
            rel_path = f"{folder}/{json_name}"
            if os.path.exists(os.path.join(REPO_DIR, rel_path)):
                stage_targets.append(rel_path)
    for folder in ('public', 'dist'):
        if os.path.exists(os.path.join(REPO_DIR, folder, 'data')):
            stage_targets.append(f"{folder}/data")
    # Frontend build output + its source fix must be committed, otherwise
    # gh-pages (HEAD:dist tree) never sees a rebuilt frontend.
    for extra in ('dist', 'src/lib/treasury-matching.ts', 'sales_watcher.py', 'scripts/treasury_history.py'):
        if os.path.exists(os.path.join(REPO_DIR, extra)):
            stage_targets.append(extra)

    if stage_targets:
        subprocess.run(
            ['git', 'add', *stage_targets],
            cwd=REPO_DIR,
            capture_output=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=60,
        )

    diff_check = subprocess.run(
        ['git', 'diff', '--staged', '--name-only'],
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        creationflags=CREATE_NO_WINDOW,
        timeout=30,
    )
    if not diff_check.stdout.strip():
        log("No changes detected in data files to commit.")
        return True

    now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    subprocess.run(
        ['git', 'commit', '-m', f'Auto-update report data: {now_str}'],
        cwd=REPO_DIR,
        capture_output=True,
        creationflags=CREATE_NO_WINDOW,
        timeout=60,
    )
    main_ok = True
    push_main = subprocess.run(
        ['git', 'push', 'origin', 'main'],
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        creationflags=CREATE_NO_WINDOW,
        timeout=60,
    )
    if push_main.returncode != 0:
        log(f"git push origin main failed, attempting pull --rebase: {push_main.stderr.strip()}")
        rebase_res = subprocess.run(
            ['git', 'pull', '--rebase', '--autostash', '-X', 'theirs', 'origin', 'main'],
            cwd=REPO_DIR,
            capture_output=True,
            text=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=60,
        )
        if rebase_res.returncode != 0:
            log(f"git pull --rebase failed, aborting rebase to keep repo clean: {rebase_res.stderr.strip()}")
            subprocess.run(['git', 'rebase', '--abort'], cwd=REPO_DIR, capture_output=True, creationflags=CREATE_NO_WINDOW)
            main_ok = False
        else:
            retry_push = subprocess.run(
                ['git', 'push', 'origin', 'main'],
                cwd=REPO_DIR,
                capture_output=True,
                text=True,
                creationflags=CREATE_NO_WINDOW,
                timeout=60,
            )
            if retry_push.returncode != 0:
                log(f"git push origin main failed after rebase: {(retry_push.stderr or '').strip()}")
                main_ok = False
    if not main_ok:
        log("Skipping gh-pages push because the main push failed.")
        return False

    # Push dist to gh-pages branch instantaneously (< 1 second) via direct tree commit
    log("Updating gh-pages branch (fast tree-commit)...")
    try:
        tree_sha = subprocess.check_output(
            ['git', 'rev-parse', 'HEAD:dist'],
            cwd=REPO_DIR,
            creationflags=CREATE_NO_WINDOW,
            timeout=15,
        ).decode().strip()

        parent_res = subprocess.run(
            ['git', 'rev-parse', 'origin/gh-pages'],
            cwd=REPO_DIR,
            capture_output=True,
            text=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=15,
        )
        parent_sha = parent_res.stdout.strip() if parent_res.returncode == 0 else ""

        commit_cmd = ['git', 'commit-tree', tree_sha, '-m', f"Auto-update site: {now_str}"]
        if parent_sha:
            commit_cmd.extend(['-p', parent_sha])

        new_commit = subprocess.check_output(
            commit_cmd,
            cwd=REPO_DIR,
            creationflags=CREATE_NO_WINDOW,
            timeout=15,
        ).decode().strip()

        push_res = subprocess.run(
            ['git', 'push', '-f', 'origin', f"{new_commit}:gh-pages"],
            cwd=REPO_DIR,
            capture_output=True,
            text=True,
            creationflags=CREATE_NO_WINDOW,
            timeout=45,
        )
        if push_res.returncode == 0:
            log("GitHub Pages updated successfully in < 1s!")
            return True
        log(f"GitHub Pages push error: {push_res.stderr}")
        return False
    except Exception as gpe:
        log(f"Fast gh-pages push warning: {gpe}")
        return False


def load_watcher_telegram_config():
    """Bot token + Chat IDs for the watcher-sent alerts summary.

    Read from watcher_telegram.json (gitignored, never commit a real token).
    The phone browser vault token CANNOT be used here — the Python watcher
    cannot read the encrypted browser vault. Returns None (and logs why)
    when the file is missing or incomplete; the watcher keeps running
    without Telegram in that case.
    """
    if not os.path.exists(TELEGRAM_CONFIG_FILE):
        return None
    try:
        with open(TELEGRAM_CONFIG_FILE, 'r', encoding='utf-8') as f:
            cfg = json.load(f)
    except Exception as e:
        log(f"Watcher Telegram config unreadable ({TELEGRAM_CONFIG_FILE}): {e}")
        return None
    token = str(cfg.get('telegram_bot_token') or '').strip()
    if not token or token.startswith('PASTE_'):
        return None
    # Chat IDs that must NEVER receive Aseel reports (user decision
    # 2026-12-20: his personal Telegram). Skipped even if configured.
    blocked_chat_ids = {'932603210'}
    chat_ids = []
    for key in ('telegram_chat_id', 'telegram_management_chat_id'):
        cid = str(cfg.get(key) or '').strip()
        if cid and not cid.startswith('PASTE_') \
                and cid not in blocked_chat_ids and cid not in chat_ids:
            chat_ids.append(cid)
    if not token or not chat_ids:
        log("Watcher Telegram config incomplete: need telegram_bot_token and at least one chat id.")
        return None
    return {'token': token, 'chat_ids': chat_ids}


def latest_sales_report_date():
    """Returns latest report_date (YYYY-MM-DD) from public/sales_data.json, or ''."""
    sales_path = os.path.join(REPO_DIR, 'public', 'sales_data.json')
    if not os.path.exists(sales_path):
        return ''
    try:
        with open(sales_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, list) and data:
            dates = [
                str((r.get('report') or {}).get('report_date') or '')
                for r in data
                if isinstance(r, dict)
            ]
            valid = [d for d in dates if d]
            return max(valid) if valid else ''
    except Exception:
        pass
    return ''


def load_alert_sent_log():
    """Alert IDs already sent, from .telegram_alerts_sent.json (gitignored)."""
    if not os.path.exists(TELEGRAM_SENT_LOG_FILE):
        return {}
    try:
        with open(TELEGRAM_SENT_LOG_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_alert_sent_log(sent):
    try:
        with open(TELEGRAM_SENT_LOG_FILE, 'w', encoding='utf-8') as f:
            json.dump(sent, f, ensure_ascii=False, indent=2)
    except Exception as e:
        log(f"Warning saving Telegram sent log: {e}")


def telegram_post_text(token, chat_id, text, dry_run=False):
    """POST one sendMessage to the Telegram Bot API with transient IPv4 retry. Returns (ok, error)."""
    if dry_run:
        return True, None
    url = (
        "https://api.telegram.org/bot"
        + urllib.parse.quote(token, safe='')
        + "/sendMessage"
    )
    data = urllib.parse.urlencode(
        {'chat_id': chat_id, 'text': text[:4000]}).encode('utf-8')
    last_err = None
    for attempt in range(3):
        if attempt > 0:
            time.sleep(1.5 * attempt)
        req = urllib.request.Request(url, data=data, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                payload = json.loads(resp.read().decode('utf-8', 'replace'))
            if payload.get('ok'):
                return True, None
            return False, str(payload.get('description') or 'Telegram API error')
        except Exception as e:
            last_err = str(e)
    return False, last_err


def run_alerts_compute_script(args):
    """Run scripts/compute_alerts_for_watcher.ts (npx tsx) and return the CompletedProcess."""
    npx_cmd = 'npx.cmd' if os.name == 'nt' else 'npx'
    cmd = [npx_cmd, 'tsx', ALERTS_COMPUTE_SCRIPT] + args
    return subprocess.run(
        cmd,
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        encoding='utf-8',
        shell=(os.name == 'nt'),
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        timeout=180,
    )


def run_alerts_summary_step(dry_run=False):
    """Send the grouped danger+warning alerts summary (WATCHER ONLY).

    Trigger (enforced by run_once, not here): only after a complete
    successful cycle — sales synced and NOT paused, inventory synced,
    GitHub push succeeded. Never on the first file change, never on
    browser open.

    The alert list + message text come from the TypeScript engine
    (scripts/compute_alerts_for_watcher.ts) — the rules are NOT duplicated
    in Python. Inventory in the summary, by severity: critical stock =
    danger, low stock = warning, moderate reconciliation shortage =
    warning; near-lead and idle items are info and are excluded by the
    danger+warning filter. High-deficit reconciliation is never emitted
    (cancelled 2026-12-03).

    Dedup: .telegram_alerts_sent.json keyed by alert ID — an alert already
    sent is never sent again. A failed send is NOT marked, so the next
    cycle retries it. Dry-run prints what would be sent and sends nothing.
    Returns True when there was nothing to send or sending succeeded.
    """
    cfg = load_watcher_telegram_config()
    if cfg is None and not dry_run:
        log("Telegram alerts skipped: watcher_telegram.json is not configured (see watcher_telegram.example.json).")
        return True

    res = run_alerts_compute_script(['--json'])
    if res.returncode != 0:
        log(f"Telegram alerts: compute script failed: {(res.stderr or res.stdout or '').strip()[:500]}")
        return False
    try:
        payload = json.loads(res.stdout)
    except Exception as e:
        log(f"Telegram alerts: could not parse compute script output: {e}")
        return False

    anomalies = payload.get('anomalies') or []
    report_date = str(payload.get('reportDate') or '')
    sent = load_alert_sent_log()
    new_ids = [
        a.get('id') for a in anomalies
        if a.get('id') and a.get('id') not in sent
    ]
    if not new_ids:
        log("Telegram alerts: no new danger/warning alerts to send.")
        return True

    fmt = run_alerts_compute_script(['--format', '--new-ids', ','.join(new_ids)])
    if fmt.returncode != 0:
        log(f"Telegram alerts: format step failed: {(fmt.stderr or fmt.stdout or '').strip()[:500]}")
        return False
    text = (fmt.stdout or '').strip()
    if not text:
        log("Telegram alerts: formatted message is empty, nothing to send.")
        return True

    if dry_run:
        chat_ids = cfg['chat_ids'] if cfg else ['<unconfigured>']
        log(
            "Telegram alerts DRY-RUN — would send to chat IDs "
            f"{chat_ids} for report {report_date} "
            f"({len(new_ids)} new alerts):\n{text}"
        )
        return True

    all_ok = True
    for chat_id in cfg['chat_ids']:
        ok, err = telegram_post_text(cfg['token'], chat_id, text)
        if ok:
            log(f"Telegram alerts sent to {chat_id} ({len(new_ids)} new alerts, report {report_date}).")
        else:
            log(f"Telegram alerts FAILED for {chat_id}: {err}")
            all_ok = False
    if not all_ok:
        return False

    now = datetime.now().isoformat(timespec='seconds')
    for alert_id in new_ids:
        sent[alert_id] = {'sentAt': now, 'reportDate': report_date}
    save_alert_sent_log(sent)
    return True


DAILY_SUMMARY_COMPUTE_SCRIPT = os.path.join(
    REPO_DIR, 'scripts', 'compute_daily_summary.ts')


def run_daily_summary_step(dry_run=False):
    """Send the 4th Telegram message: the daily summary (NO alerts).

    Sender/timing CONFIRMED by the user 2026-12-04: the WATCHER, after the
    day's report stabilises (complete successful cycle), like the alerts
    summary. Called from run_once under the same trigger conditions.
    --daily-summary-dry-run previews the message without sending.

    The text comes from scripts/compute_daily_summary.ts (deterministic,
    no LLM tokens, no alert details — inventory appears as counts only).
    Dedup key in the shared sent log: daily_summary:<reportDate>.
    Returns True when there was nothing to send or sending succeeded.
    """
    cfg = load_watcher_telegram_config()
    if cfg is None and not dry_run:
        log("Daily summary skipped: watcher_telegram.json is not configured (see watcher_telegram.example.json).")
        return True

    npx_cmd = 'npx.cmd' if os.name == 'nt' else 'npx'
    res = subprocess.run(
        [npx_cmd, 'tsx', DAILY_SUMMARY_COMPUTE_SCRIPT],
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        encoding='utf-8',
        shell=(os.name == 'nt'),
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        timeout=180,
    )
    if res.returncode != 0:
        log(f"Daily summary: compute script failed: {(res.stderr or res.stdout or '').strip()[:500]}")
        return False
    text = (res.stdout or '').strip()
    if not text:
        log("Daily summary: computed text is empty, nothing to send.")
        return True

    # Report date is the first line: "ملخص اليوم — YYYY-MM-DD".
    report_date = ""
    first_line = text.splitlines()[0] if text.splitlines() else ""
    if "—" in first_line:
        report_date = first_line.rsplit("—", 1)[-1].strip()
    sent = load_alert_sent_log()
    key = f"daily_summary:{report_date}" if report_date else "daily_summary:unknown"
    if key in sent:
        log(f"Daily summary: already sent for {report_date}, skipping.")
        return True

    if dry_run:
        chat_ids = cfg['chat_ids'] if cfg else ['<unconfigured>']
        log(
            "Daily summary DRY-RUN — would send to chat IDs "
            f"{chat_ids} for report {report_date}:\n{text}"
        )
        return True

    all_ok = True
    for chat_id in cfg['chat_ids']:
        ok, err = telegram_post_text(cfg['token'], chat_id, text)
        if ok:
            log(f"Daily summary sent to {chat_id} (report {report_date}).")
        else:
            log(f"Daily summary FAILED for {chat_id}: {err}")
            all_ok = False
    if not all_ok:
        return False

    sent[key] = {
        'sentAt': datetime.now().isoformat(timespec='seconds'),
        'reportDate': report_date,
    }
    save_alert_sent_log(sent)
    return True


def load_eod_state():
    if not os.path.exists(EOD_STATE_FILE):
        return {}
    try:
        with open(EOD_STATE_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_eod_state(state):
    try:
        with open(EOD_STATE_FILE, 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
    except Exception as e:
        log(f"Warning saving EOD state: {e}")


def should_preserve_pending_eod_state(state, today_str, latest_sales_dt, sent_log):
    """Keep an unsent completed prior day's EOD state so PC sleep/off overnight
    never drops Reports 4 & 5 if shutdown happened during the quiet window."""
    if not isinstance(state, dict):
        return False
    prev_date = str(state.get("date") or "")
    if not prev_date or prev_date >= today_str:
        return False
    if f"pdf_eod:{prev_date}" in sent_log or f"eod_done:{prev_date}" in sent_log or f"daily_summary:{prev_date}" in sent_log:
        return False
    if state.get("sales_paused") or not state.get("last_sync_ok"):
        return False
    return (
        state.get("synced_report_date") == prev_date
        and state.get("synced_sales_date") == prev_date
        and state.get("synced_invoices_date") == prev_date
        and latest_sales_dt == prev_date
    )


def evaluate_eod_send_readiness(
    state,
    today_str,
    now_ts,
    latest_sales_dt,
    files_dirty=False,
    min_quiet_seconds=EOD_QUIET_SECONDS,
    target_date=None,
):
    """Pure trigger evaluator for end-of-day Reports 4 & 5.

    Fires ONLY at the first stable moment (any hour of the day) when:
    1. Sales file date, invoices file date, and synced report date all match target_date.
    2. Last sync completed cleanly (not paused, sales/inv/push succeeded).
    3. All watched files have remained unchanged for at least min_quiet_seconds (3 min).
    """
    expected_date = target_date or today_str
    if files_dirty:
        return False, "files_changed_now", float(min_quiet_seconds)
    if not isinstance(state, dict) or state.get("date") != expected_date:
        return False, "no_sync_today", float(min_quiet_seconds)
    if state.get("sales_paused"):
        return False, "sales_sync_paused", float(min_quiet_seconds)
    if not state.get("last_sync_ok"):
        return False, "sync_incomplete", float(min_quiet_seconds)
    if state.get("synced_sales_date") != expected_date:
        return False, f"sales_date_mismatch:{state.get('synced_sales_date')}", 0.0
    if state.get("synced_invoices_date") != expected_date:
        return False, f"invoices_date_mismatch:{state.get('synced_invoices_date')}", 0.0
    if state.get("synced_report_date") != expected_date or latest_sales_dt != expected_date:
        return False, f"report_date_mismatch:{latest_sales_dt}", 0.0
    quiet_since = float(state.get("quiet_since_ts") or 0.0)
    if quiet_since <= 0:
        return False, "missing_quiet_timestamp", float(min_quiet_seconds)
    elapsed = max(0.0, float(now_ts) - quiet_since)
    if elapsed < float(min_quiet_seconds):
        return False, "waiting_quiet_window", float(min_quiet_seconds) - elapsed
    return True, "ready", 0.0


def run_eod_pdfs_step(dry_run=False):
    """Run scripts/send_daily_pdfs.ts to send Sales + Cashflow mobile-layout PDFs."""
    cfg = load_watcher_telegram_config()
    if cfg is None and not dry_run:
        log("EOD PDFs skipped: watcher_telegram.json is not configured.")
        return True
    update_heartbeat()
    npx_cmd = 'npx.cmd' if os.name == 'nt' else 'npx'
    cmd = [npx_cmd, 'tsx', PDF_DAILY_SCRIPT] + (['--dry-run'] if dry_run else [])
    res = subprocess.run(
        cmd,
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        encoding='utf-8',
        shell=(os.name == 'nt'),
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        timeout=240,
    )
    if res.returncode != 0:
        log(f"EOD PDFs failed: {(res.stderr or res.stdout or '').strip()[:500]}")
        return False
    if res.stderr and res.stderr.strip():
        log(res.stderr.strip())
    return True


def maybe_run_eod_telegram(eod_state, today_str, now_ts, latest_sales_dt, files_dirty=False):
    """Sends Sales + Cashflow mobile-layout PDFs once per day, 5 minutes after
    all watched files stabilize and sync completes cleanly.
    """
    target_date = str(eod_state.get("date") or today_str)
    sent = load_alert_sent_log()
    done_key = f"pdf_eod:{target_date}"
    if done_key in sent:
        return eod_state
    ready, reason, remaining = evaluate_eod_send_readiness(
        eod_state,
        today_str=today_str,
        now_ts=now_ts,
        latest_sales_dt=latest_sales_dt,
        files_dirty=files_dirty,
        min_quiet_seconds=EOD_QUIET_SECONDS,
        target_date=target_date,
    )
    if not ready:
        if eod_state.get("last_logged_reason") != reason:
            if reason == "waiting_quiet_window":
                mins = int((remaining + 59) // 60)
                log(
                    f"End-of-day data ready for {target_date}; waiting {mins} min "
                    f"of watched-file quietness ({EOD_QUIET_SECONDS // 60}m rule) before sending PDFs."
                )
            elif reason != "no_sync_today":
                log(f"End-of-day PDFs waiting ({reason}).")
            eod_state["last_logged_reason"] = reason
            save_eod_state(eod_state)
        return eod_state

    eod_state["last_logged_reason"] = "ready"
    save_eod_state(eod_state)
    ok = False
    try:
        ok = bool(run_eod_pdfs_step(dry_run=False))
    except Exception as pe:
        log(f"EOD PDFs error: {pe}")
    if ok:
        sent = load_alert_sent_log()
        sent[done_key] = {
            'sentAt': datetime.now().isoformat(timespec='seconds'),
            'reportDate': target_date,
        }
        save_alert_sent_log(sent)
    return eod_state


def treasury_last_updated():
    """Return treasury dashboard lastUpdated, or None on any failure (never raises)."""
    global _last_treasury_check_ts
    now = time.time()
    if now - _last_treasury_check_ts < TREASURY_CHECK_INTERVAL_SECONDS:
        return None
    _last_treasury_check_ts = now
    try:
        url = TREASURY_DATA_URL + '?t=' + str(int(now))
        req = urllib.request.Request(url, headers={'User-Agent': 'sales-watcher', 'Cache-Control': 'no-cache'})
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.loads(r.read().decode('utf-8'))
        return str(data.get('lastUpdated') or '') or None
    except Exception as e:
        log(f"Treasury check warning: {e}")
        return None


def frontend_src_newest_mtime():
    newest = 0.0
    src_dir = os.path.join(REPO_DIR, 'src')
    for root, _dirs, files in os.walk(src_dir):
        for name in files:
            try:
                newest = max(newest, os.path.getmtime(os.path.join(root, name)))
            except OSError:
                pass
    for extra in ('index.html', 'vite.config.spa.ts', 'package.json'):
        try:
            newest = max(newest, os.path.getmtime(os.path.join(REPO_DIR, extra)))
        except OSError:
            pass
    return newest


def frontend_build_needed(last_mtimes):
    dist_index = os.path.join(REPO_DIR, 'dist', 'index.html')
    dist_mtime = os.path.getmtime(dist_index) if os.path.exists(dist_index) else 0.0
    src_mtime = frontend_src_newest_mtime()
    if src_mtime <= dist_mtime:
        return 0.0
    if abs(float(last_mtimes.get('__frontend_build_attempt_src_mtime__', 0.0)) - src_mtime) < 0.01:
        return 0.0
    return src_mtime


def build_frontend():
    log("Frontend source changed. Running npm run build...")
    npm_cmd = 'npm.cmd' if os.name == 'nt' else 'npm'
    try:
        res = subprocess.run(
            [npm_cmd, 'run', 'build'],
            cwd=REPO_DIR,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            shell=(os.name == 'nt'),
            creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
            timeout=900,
        )
    except Exception as e:
        log(f"Frontend build failed to start: {e}")
        return False
    tail = ((res.stdout or '') + (res.stderr or '')).strip()[-800:]
    dist_index = os.path.join(REPO_DIR, 'dist', 'index.html')
    dist_mtime = os.path.getmtime(dist_index) if os.path.exists(dist_index) else 0.0
    if dist_mtime >= frontend_src_newest_mtime():
        log(f"Frontend build done (exit {res.returncode}). {tail[-300:]}")
        return True
    log(f"Frontend build FAILED (exit {res.returncode}). {tail}")
    return False


def run_once(force=False):
    update_heartbeat()
    clean_stale_git_locks()
    try:
        today_str = datetime.now().strftime('%Y-%m-%d')
        cur_sales_mtimes = get_mtimes_for_paths(SALES_WATCHED_FILES)
        cur_inv_mtimes = get_mtimes_for_paths(get_inventory_watched_files())
        inv_script_mtime = os.path.getmtime(INV_EXTRACT_SCRIPT) if os.path.exists(INV_EXTRACT_SCRIPT) else 0.0

        last_mtimes = {}
        if os.path.exists(MTIMES_FILE):
            try:
                with open(MTIMES_FILE, 'r', encoding='utf-8') as mf:
                    last_mtimes = json.load(mf)
            except Exception:
                pass

        sales_changed = force or any(last_mtimes.get(f) != m for f, m in cur_sales_mtimes.items())
        treasury_updated = treasury_last_updated()
        treasury_changed = bool(treasury_updated) and last_mtimes.get('__treasury_last_updated__') != treasury_updated
        if treasury_changed:
            sales_changed = True
        inv_missing = not os.path.exists(os.path.join(REPO_DIR, 'public', 'inventory_data.json'))
        inv_script_changed = abs(float(last_mtimes.get('__script_extract_inventory__', 0.0)) - inv_script_mtime) > 0.01
        inv_changed = force or inv_missing or inv_script_changed or any(last_mtimes.get(f) != m for f, m in cur_inv_mtimes.items())
        frontend_src_mtime = frontend_build_needed(last_mtimes)
        frontend_changed = frontend_src_mtime > 0

        all_mtimes = list(cur_sales_mtimes.values()) + list(cur_inv_mtimes.values())
        max_watched_mtime = max(all_mtimes) if all_mtimes else 0.0
        now_ts = time.time()

        latest_dt = latest_sales_report_date()
        eod_state = load_eod_state()
        if eod_state.get("date") != today_str and not should_preserve_pending_eod_state(
            eod_state, today_str, latest_dt, load_alert_sent_log()
        ):
            eod_state = {
                "date": today_str,
                "last_sales_ok": False,
                "last_inv_ok": True,
                "last_sync_ok": False,
                "sales_paused": False,
                "synced_report_date": "",
                "synced_sales_date": "",
                "synced_invoices_date": "",
                "quiet_since_ts": max(now_ts, max_watched_mtime) if (sales_changed or inv_changed) else 0.0,
                "last_logged_reason": "",
            }

        if not sales_changed and not inv_changed and not frontend_changed:
            if max_watched_mtime > float(eod_state.get("quiet_since_ts") or 0.0):
                eod_state["quiet_since_ts"] = max(now_ts, max_watched_mtime)
                save_eod_state(eod_state)
            maybe_run_eod_telegram(
                eod_state,
                today_str=today_str,
                now_ts=time.time(),
                latest_sales_dt=latest_sales_report_date(),
                files_dirty=False,
            )
            return True

        log(f"Detected changes (sales={sales_changed}, inventory={inv_changed}, frontend={frontend_changed}). Running extractors...")

        if frontend_changed:
            if build_frontend():
                sales_changed = True
            else:
                log("Frontend build failed; publishing data only, will not retry until source changes again.")
                sales_changed = True

        changed_paths = []
        if sales_changed:
            changed_paths.extend(SALES_WATCHED_FILES)
        if inv_changed:
            changed_paths.extend(get_inventory_watched_files())
        wait_for_files_settled(changed_paths)

        # Refresh post-settle mtime so the quiet clock starts AFTER files stop moving
        post_sales_mtimes = get_mtimes_for_paths(SALES_WATCHED_FILES)
        post_inv_mtimes = get_mtimes_for_paths(get_inventory_watched_files())
        post_all = list(post_sales_mtimes.values()) + list(post_inv_mtimes.values())
        post_max_mtime = max(post_all) if post_all else max_watched_mtime

        sales_ok, sales_paused, sync_meta = (True, False, {})
        if sales_changed:
            sales_ok, sales_paused, sync_meta = sync_sales_and_cashflow()

        inv_ok = True
        if inv_changed:
            inv_ok = sync_inventory(force=force)

        if not sales_ok and not inv_ok:
            eod_state["last_sync_ok"] = False
            eod_state["quiet_since_ts"] = max(time.time(), post_max_mtime)
            eod_state["last_logged_reason"] = ""
            save_eod_state(eod_state)
            return False

        try:
            sys.path.insert(0, os.path.join(REPO_DIR, 'scripts'))
            from source_db_indexer import sync_source_index
            idx_res = sync_source_index(force=False)
            if idx_res.get('updated'):
                log(f"Source SQLite index updated: {idx_res['updated']}")
        except Exception as sde:
            log(f"Source SQLite index warning: {sde}")

        push_ok = False
        try:
            update_heartbeat()
            push_ok = bool(push_data_to_github())
        except Exception as ge:
            log(f"Git push warning: {ge}")
            push_ok = False

        if sales_changed:
            eod_state["sales_paused"] = bool(sales_paused)
            eod_state["last_sales_ok"] = bool(sales_ok and not sales_paused)
            if sales_ok and not sales_paused and sync_meta:
                rep_dt = str(sync_meta.get("reportDate") or "")
                if rep_dt:
                    eod_state["date"] = rep_dt
                eod_state["synced_report_date"] = rep_dt
                eod_state["synced_sales_date"] = str(sync_meta.get("collectionsFileDate") or "")
                eod_state["synced_invoices_date"] = str(sync_meta.get("invoiceFileDate") or "")
            else:
                eod_state["synced_report_date"] = ""
                eod_state["synced_sales_date"] = ""
                eod_state["synced_invoices_date"] = ""

        if inv_changed:
            eod_state["last_inv_ok"] = bool(inv_ok)

        eod_state["last_sync_ok"] = bool(
            eod_state.get("last_sales_ok")
            and eod_state.get("last_inv_ok", True)
            and not eod_state.get("sales_paused")
            and push_ok
        )
        # Every file change resets the quietness countdown
        eod_state["quiet_since_ts"] = max(time.time(), post_max_mtime)
        eod_state["last_logged_reason"] = ""
        save_eod_state(eod_state)

        maybe_run_eod_telegram(
            eod_state,
            today_str=today_str,
            now_ts=time.time(),
            latest_sales_dt=latest_sales_report_date(),
            files_dirty=True,
        )

        updated_mtimes = dict(last_mtimes)
        if frontend_changed:
            updated_mtimes['__frontend_build_attempt_src_mtime__'] = frontend_src_mtime
        if sales_changed and sales_ok and not sales_paused:
            updated_mtimes.update(post_sales_mtimes)
            if treasury_updated:
                updated_mtimes['__treasury_last_updated__'] = treasury_updated
        if inv_changed and inv_ok:
            updated_mtimes.update(post_inv_mtimes)
            updated_mtimes['__script_extract_inventory__'] = inv_script_mtime

        with open(MTIMES_FILE, 'w', encoding='utf-8') as mf:
            json.dump(updated_mtimes, mf)

        log("Cycle completed successfully.")
        return sales_ok and inv_ok
    except Exception as e:
        log(f"FATAL in run_once: {e}")
        log(traceback.format_exc())
        return False


MORNING_DAILY_SCRIPT = os.path.join(
    REPO_DIR, 'scripts', 'send_daily_telegram.ts')


def run_morning_daily_reports_step(dry_run=False):
    """Run the 10:45 AM Node sender for Reports 1, 2, 3 (due, VIP, late).

    Runs once per day at/after 10:45 AM on the work PC using watcher_telegram.json
    and shared Firestore ai_settings/telegram_sent (browser 11:00+ stays fallback).
    """
    now = datetime.now()
    if not dry_run and (now.hour, now.minute) < (10, 45):
        return True
    if not dry_run and load_watcher_telegram_config() is None:
        return True

    today_str = datetime.now().strftime('%Y-%m-%d')
    done_key = f"morning_done:{today_str}"
    sent = load_alert_sent_log()
    if not dry_run and done_key in sent:
        return True

    update_heartbeat()
    npx_cmd = 'npx.cmd' if os.name == 'nt' else 'npx'
    cmd = [npx_cmd, 'tsx', MORNING_DAILY_SCRIPT] + (['--dry-run'] if dry_run else [])
    res = subprocess.run(
        cmd,
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        encoding='utf-8',
        shell=(os.name == 'nt'),
        creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
        timeout=180,
    )
    if res.returncode != 0:
        log(f"Morning daily Telegram failed: {(res.stderr or res.stdout or '').strip()[:500]}")
        return False
    if dry_run:
        if res.stdout:
            print(res.stdout)
        return True
    if res.stderr and res.stderr.strip():
        log(res.stderr.strip())
    sent[done_key] = {'sentAt': datetime.now().isoformat(timespec='seconds')}
    save_alert_sent_log(sent)
    return True


def run_loop(interval_seconds=20):
    if not acquire_single_instance_lock():
        log("Another instance of sales_watcher is already running. Exiting cleanly.")
        sys.exit(0)

    log(f"=== Unified Sales & Inventory Watcher Started (PID: {os.getpid()}, Interval: {interval_seconds}s) ===")
    log(f"Sales files: {SALES_WATCHED_FILES}")
    log(f"Inventory files: {get_inventory_watched_files()}")
    update_heartbeat()
    start_heartbeat_thread()

    while True:
        try:
            restart_if_code_updated()
            update_heartbeat()
            run_once(force=False)
            run_morning_daily_reports_step(dry_run=False)
        except Exception as e:
            log(f"Recovered from error in loop: {e}")
        time.sleep(interval_seconds)


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--once':
        sys.exit(0 if run_once(force=True) else 1)
    elif len(sys.argv) > 1 and sys.argv[1] == '--check':
        sys.exit(0 if run_once(force=False) else 1)
    elif len(sys.argv) > 1 and sys.argv[1] == '--telegram-dry-run':
        # Prints what the alerts summary would send, without calling
        # Telegram and without writing the sent log.
        sys.exit(0 if run_alerts_summary_step(dry_run=True) else 1)
    elif len(sys.argv) > 1 and sys.argv[1] == '--daily-summary-dry-run':
        # Prints what the daily summary would send.
        sys.exit(0 if run_daily_summary_step(dry_run=True) else 1)
    elif len(sys.argv) > 1 and sys.argv[1] == '--morning-dry-run':
        sys.exit(0 if run_morning_daily_reports_step(dry_run=True) else 1)
    else:
        run_loop(20)
