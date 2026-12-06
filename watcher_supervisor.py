#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
watcher_supervisor.py — المشرف الذكي لحماية مراقب المبيعات والمخزون من التوقف أو العمل بنسخة قديمة
يعمل هذا السكربت دورياً عبر Windows Task Scheduler كل دقيقة:
1. يفحص نبض المراقب (.watcher_heartbeat) وصلاحية الـ PID.
2. يتحقق أن النسخة العاملة في الذاكرة تطابق آخر تعديل لملف sales_watcher.py.
3. إذا كان متوقفاً أو يعمل بنسخة قديمة، يقوم بإنهاء النسخة القديمة وإحياء نسخة جديدة بصمت تام.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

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
DETACHED_PROCESS = 0x00000008

REPO_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(REPO_DIR, 'watcher.log')
HEARTBEAT_FILE = os.path.join(REPO_DIR, '.watcher_heartbeat')
WATCHER_SCRIPT = os.path.join(REPO_DIR, 'sales_watcher.py')
TUNNEL_HEARTBEAT_FILE = os.path.join(REPO_DIR, '.tunnel_heartbeat')
TUNNEL_SCRIPT = os.path.join(REPO_DIR, 'scripts', 'freellm_tunnel.py')
TG_BOT_HEARTBEAT_FILE = os.path.join(REPO_DIR, '.tg_bot_heartbeat')
TG_BOT_LOCK_FILE = os.path.join(REPO_DIR, '.tg_bot.lock')
TG_BOT_SCRIPT = os.path.join(REPO_DIR, 'scripts', 'telegram_bot_bridge.ts')
TG_CONFIG_FILE = os.path.join(REPO_DIR, 'watcher_telegram.json')


def log(msg):
    timestamp = time.strftime('%Y-%m-%d %H:%M:%S')
    line = f'[{timestamp}] [Supervisor] {msg}'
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


def is_pid_alive(pid):
    if pid <= 0:
        return False
    if os.name == 'nt':
        try:
            res = subprocess.run(
                ['tasklist', '/FI', f'PID eq {pid}', '/NH'],
                capture_output=True,
                text=True,
                creationflags=CREATE_NO_WINDOW,
                timeout=10,
            )
            return str(pid) in (res.stdout or '')
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def stop_stale_pid(pid, lock_path=None):
    if pid <= 0:
        return
    try:
        if os.name == 'nt':
            subprocess.run(
                ['taskkill', '/PID', str(pid), '/T', '/F'],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                timeout=10,
            )
        else:
            os.kill(pid, 9)
        log(f"Terminated stale watcher PID {pid} so updated script can start.")
        if lock_path and os.path.exists(lock_path):
            deadline = time.time() + 3.0
            while time.time() < deadline and os.path.exists(lock_path):
                time.sleep(0.15)
            if os.path.exists(lock_path):
                try:
                    os.remove(lock_path)
                except Exception:
                    pass
    except Exception as e:
        log(f"Warning terminating stale PID {pid}: {e}")


def is_daemon_healthy(
    heartbeat_path=HEARTBEAT_FILE,
    script_path=WATCHER_SCRIPT,
    max_age_seconds=60,
    lock_path=None,
):
    if not os.path.exists(heartbeat_path):
        return False
    try:
        with open(heartbeat_path, 'r', encoding='utf-8') as f:
            content = f.read().strip()
        if not content:
            return False
        parts = content.split('|')
        ts = float(parts[0])
        if (time.time() - ts) >= max_age_seconds:
            pid = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
            if pid and is_pid_alive(pid):
                stop_stale_pid(pid, lock_path=lock_path)
            return False

        pid = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
        if pid and not is_pid_alive(pid):
            log(f"Heartbeat PID {pid} is no longer running.")
            return False

        disk_mtime = os.path.getmtime(script_path) if os.path.exists(script_path) else 0.0
        if len(parts) >= 3:
            running_mtime = float(parts[2])
            if abs(running_mtime - disk_mtime) > 0.01:
                log(f"Script changed on disk ({running_mtime} -> {disk_mtime}); forcing restart.")
                stop_stale_pid(pid, lock_path=lock_path)
                return False
        elif disk_mtime > ts:
            log("Legacy heartbeat lacks script version; forcing restart.")
            stop_stale_pid(pid, lock_path=lock_path)
            return False

        return True
    except Exception:
        return False


def revive_daemon(script_path=WATCHER_SCRIPT, label="sales_watcher"):
    log(f"{label} daemon is missing, stale, or dead. Reviving now...")

    python_exe = sys.executable
    pythonw_exe = python_exe.replace("python.exe", "pythonw.exe")
    if not os.path.exists(pythonw_exe):
        pythonw_exe = python_exe

    try:
        flags = CREATE_NO_WINDOW | DETACHED_PROCESS if os.name == 'nt' else 0
        subprocess.Popen(
            [pythonw_exe, script_path],
            cwd=REPO_DIR,
            creationflags=flags,
            close_fds=True,
        )
        log(f"Spawned fresh {label} daemon via pythonw.")
    except Exception as e:
        log(f"Failed to spawn {label} daemon: {e}")


def is_telegram_bridge_configured():
    if not os.path.exists(TG_CONFIG_FILE) or not os.path.exists(TG_BOT_SCRIPT):
        return False
    try:
        with open(TG_CONFIG_FILE, 'r', encoding='utf-8') as f:
            cfg = json.load(f)
        token = str(cfg.get('telegram_bot_token') or '').strip()
        if not token or token.startswith('PASTE_'):
            return False
        for k in ('telegram_chat_id', 'telegram_management_chat_id'):
            v = str(cfg.get(k) or '').strip()
            if v and not v.startswith('PASTE_'):
                return True
    except Exception:
        pass
    return False


def find_node_executable():
    which_node = shutil.which('node')
    if which_node and os.path.exists(which_node):
        return which_node
    for candidate in (
        r'C:\Program Files\nodejs\node.exe',
        r'C:\Program Files (x86)\nodejs\node.exe',
    ):
        if os.path.exists(candidate):
            return candidate
    return None


def get_node_tsx_args(node_exe):
    """Uses single-process --import tsx on Node >= 20.6 (fallback --loader tsx on older)."""
    try:
        res = subprocess.run(
            [node_exe, '-v'],
            capture_output=True,
            text=True,
            creationflags=CREATE_NO_WINDOW if os.name == 'nt' else 0,
            timeout=5,
        )
        m = re.match(r'v?(\d+)\.(\d+)', (res.stdout or '').strip())
        if m:
            major, minor = int(m.group(1)), int(m.group(2))
            if major > 20 or (major == 20 and minor >= 6):
                return ['--import', 'tsx']
    except Exception:
        pass
    return ['--loader', 'tsx']


def revive_telegram_bridge():
    node_exe = find_node_executable()
    if not node_exe:
        log("Cannot revive telegram_bot_bridge: node executable not found.")
        return
    tsx_pkg = os.path.join(REPO_DIR, 'node_modules', 'tsx')
    if not os.path.exists(tsx_pkg):
        log("Cannot revive telegram_bot_bridge: node_modules/tsx not installed.")
        return

    tsx_args = get_node_tsx_args(node_exe)
    try:
        flags = CREATE_NO_WINDOW | DETACHED_PROCESS if os.name == 'nt' else 0
        subprocess.Popen(
            [node_exe] + tsx_args + [TG_BOT_SCRIPT],
            cwd=REPO_DIR,
            creationflags=flags,
            close_fds=True,
        )
        log(f"Spawned fresh telegram_bot_bridge daemon directly via node ({' '.join(tsx_args)}).")
    except Exception as e:
        log(f"Failed to spawn telegram_bot_bridge daemon: {e}")


def main():
    if not is_daemon_healthy(HEARTBEAT_FILE, WATCHER_SCRIPT, max_age_seconds=60):
        revive_daemon(WATCHER_SCRIPT, "sales_watcher")
    if os.path.exists(TUNNEL_SCRIPT) and not is_daemon_healthy(
        TUNNEL_HEARTBEAT_FILE, TUNNEL_SCRIPT, max_age_seconds=60
    ):
        revive_daemon(TUNNEL_SCRIPT, "freellm_tunnel")
    if is_telegram_bridge_configured() and not is_daemon_healthy(
        TG_BOT_HEARTBEAT_FILE,
        TG_BOT_SCRIPT,
        max_age_seconds=60,
        lock_path=TG_BOT_LOCK_FILE,
    ):
        revive_telegram_bridge()


if __name__ == '__main__':
    main()
