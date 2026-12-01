#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Shared weekly treasury snapshot fetcher and merger.

Eliminates GitHub REST API rate-limit failures and single-day wipeouts by:
1. Using a shallow bare Git mirror via Git Smart HTTP (zero REST API rate limit, zero pagination caps).
2. Falling back to authenticated, paginated GitHub REST API requests with retries.
3. Overlaying today's live treasury feed without ever discarding previously cached days of the active week.
"""

from functools import lru_cache
import datetime
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request

TREASURY_REPO_URL = "https://github.com/cowshedelnour-glitch/treasury-dashboard.git"
TREASURY_LIVE_URL = "https://cowshedelnour-glitch.github.io/treasury-dashboard/data.json"
TREASURY_COMMITS_API = "https://api.github.com/repos/cowshedelnour-glitch/treasury-dashboard/commits"
TREASURY_RAW_BASE = "https://raw.githubusercontent.com/cowshedelnour-glitch/treasury-dashboard"
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

_CACHED_GH_TOKEN = None
_TOKEN_LOOKUP_DONE = False


@lru_cache(maxsize=4096)
def normalize_arabic(text):
    if not text:
        return ""
    text = str(text).strip()
    text = text.replace("أ", "ا").replace("إ", "ا").replace("آ", "ا")
    text = text.replace("ة", "ه").replace("ى", "ي")
    text = text.replace("عبد ", "عبد")
    for ch in ["(", ")", "-", "/", "\\", "_", ".", ",", "،"]:
        text = text.replace(ch, " ")
    return " ".join(text.split())


TREASURY_CUSTOMER_ALIASES = {
    normalize_arabic("احمد عدلي مصطفي"): "اشرف عدلي مصطفي",
    normalize_arabic("احمد عدلي"): "اشرف عدلي مصطفي",
    normalize_arabic("احمد عدلى مصطفى"): "اشرف عدلي مصطفي",
    normalize_arabic("احمد عدلى"): "اشرف عدلي مصطفي",
    normalize_arabic("جمعه محمد عزوز"): "جمعه محمد عزوز(العياط)",
    normalize_arabic("جمعه محمد عزوز العياط"): "جمعه محمد عزوز(العياط)",
    normalize_arabic("سيد خالد السواق"): "سيد خالد السواق-الحموي",
    normalize_arabic("سيد خالد"): "سيد خالد السواق-الحموي",
    normalize_arabic("عيد احمد عبدالفتاح"): "عيد احمد عبد الفتاح(ابو السعود)",
    normalize_arabic("عيد احمد عبد الفتاح"): "عيد احمد عبد الفتاح(ابو السعود)",
    normalize_arabic("توفيق محمد"): "توفيق محمد (نجع العرب)",
    normalize_arabic("سلامه حمدي"): "سلامه حمدي ( البرنسة)",
    normalize_arabic("حسام عدلي عبود"): "حسام عدلي عبود(قيصر)",
    normalize_arabic("محمد احمد مرداش"): "احمد محمد مرداشي (وحيد كامل)",
    normalize_arabic("الخيرات"): "مزرعه الخيرات",
}


def is_internal_treasury_tx(norm_desc):
    if not norm_desc:
        return True
    internal_markers = ("النور نقد", "نقديه النور", "نقدية النور", "نقدي النور")
    return any(m in norm_desc for m in internal_markers) or norm_desc in ("النور", "معلف النور")


def get_github_auth_token():
    """Return a GitHub token from env or local `gh` CLI to raise REST API limit from 60 to 5000/hr."""
    global _CACHED_GH_TOKEN, _TOKEN_LOOKUP_DONE
    if _TOKEN_LOOKUP_DONE:
        return _CACHED_GH_TOKEN

    _TOKEN_LOOKUP_DONE = True
    for env_key in ("GITHUB_TOKEN", "GH_TOKEN"):
        val = os.environ.get(env_key, "").strip()
        if val:
            _CACHED_GH_TOKEN = val
            return _CACHED_GH_TOKEN

    try:
        res = subprocess.run(
            ["gh", "auth", "token"],
            capture_output=True,
            text=True,
            timeout=3,
            creationflags=CREATE_NO_WINDOW,
        )
        if res.returncode == 0 and res.stdout.strip():
            _CACHED_GH_TOKEN = res.stdout.strip()
    except Exception:
        pass
    return _CACHED_GH_TOKEN


def _http_get_json(url, headers=None, timeout=10, retries=3):
    req_headers = {"User-Agent": "Mozilla/5.0"}
    if headers:
        req_headers.update(headers)
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=req_headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as err:
            last_err = err
            if attempt + 1 < retries:
                time.sleep(0.6 * (attempt + 1))
    raise last_err


def _sanitize_tx_item(item, fallback_date, idx, week_start, week_end, default_type="خزينة"):
    i_amt = float(item.get("amount", 0) or 0)
    i_desc = str(item.get("description", "")).strip()
    i_type = str(item.get("type", default_type)).strip() or default_type
    i_date = str(item.get("date", fallback_date)).strip() or fallback_date
    if not (week_start <= i_date <= week_end):
        return None, None
    i_rcpt = str(item.get("receipt", "")).strip() or f"live_{i_date}_{idx}"
    norm_i = normalize_arabic(i_desc)
    if i_amt <= 0 or not norm_i or is_internal_treasury_tx(norm_i):
        return None, None
    if norm_i in TREASURY_CUSTOMER_ALIASES:
        i_desc = TREASURY_CUSTOMER_ALIASES[norm_i]
    sig = f"{i_date}_{norm_i}_{i_amt}_{i_rcpt}"
    return sig, {
        "receipt": i_rcpt,
        "amount": i_amt,
        "description": i_desc,
        "type": i_type,
        "date": i_date,
    }


def _parse_snapshot_transactions(snap_data, fallback_date, week_start, week_end, default_type="خزينة"):
    incoming_list = snap_data.get("transactions", {}).get("incoming", []) or []
    results = []
    seen_sigs = set()
    for idx, item in enumerate(incoming_list):
        sig, tx = _sanitize_tx_item(item, fallback_date, idx, week_start, week_end, default_type)
        if tx and sig not in seen_sigs:
            seen_sigs.add(sig)
            results.append((sig, tx))
    return results


def _fetch_snapshots_via_git(week_start, week_end):
    """Fetch weekly commits & data.json via Git Smart HTTP (bypasses GitHub REST API rate limits)."""
    mirror_dir = os.path.join(tempfile.gettempdir(), "elnour_treasury_dashboard_cache.git")
    since_dt = (datetime.date.fromisoformat(week_start) - datetime.timedelta(days=2)).strftime("%Y-%m-%d")
    pad_start = (datetime.date.fromisoformat(week_start) - datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    pad_end = (datetime.date.fromisoformat(week_end) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")

    try:
        if os.path.exists(mirror_dir):
            fetch_res = subprocess.run(
                ["git", "-C", mirror_dir, "fetch", f"--shallow-since={since_dt}", "origin", "+HEAD:refs/heads/main"],
                capture_output=True,
                text=True,
                timeout=20,
                creationflags=CREATE_NO_WINDOW,
            )
            if fetch_res.returncode != 0:
                shutil.rmtree(mirror_dir, ignore_errors=True)

        if not os.path.exists(mirror_dir):
            clone_res = subprocess.run(
                ["git", "clone", "--bare", f"--shallow-since={since_dt}", TREASURY_REPO_URL, mirror_dir],
                capture_output=True,
                text=True,
                timeout=30,
                creationflags=CREATE_NO_WINDOW,
            )
            if clone_res.returncode != 0:
                raise RuntimeError(clone_res.stderr.strip() or "git clone failed")

        log_out = subprocess.check_output(
            ["git", "-C", mirror_dir, "log", "--format=%H|%aI", "refs/heads/main"],
            text=True,
            encoding="utf-8",
            timeout=10,
            creationflags=CREATE_NO_WINDOW,
        ).strip()

        latest_sha_by_local_date = {}
        for line in log_out.splitlines():
            if "|" not in line:
                continue
            sha, iso = line.split("|", 1)
            dt_local = iso.split("T")[0].strip()
            if pad_start <= dt_local <= pad_end and dt_local not in latest_sha_by_local_date:
                latest_sha_by_local_date[dt_local] = sha

        snapshots_by_date = {}
        for dt_local in sorted(latest_sha_by_local_date.keys(), reverse=True):
            sha = latest_sha_by_local_date[dt_local]
            try:
                raw_json = subprocess.check_output(
                    ["git", "-C", mirror_dir, "show", f"{sha}:data.json"],
                    text=True,
                    encoding="utf-8",
                    timeout=8,
                    creationflags=CREATE_NO_WINDOW,
                )
                snap_data = json.loads(raw_json)
                rep_date = str(snap_data.get("reportDate", "")).strip() or dt_local
                if week_start <= rep_date <= week_end and rep_date not in snapshots_by_date:
                    snapshots_by_date[rep_date] = snap_data
            except Exception as e_show:
                print(f"Note: git show error for {dt_local}: {e_show}")

        return snapshots_by_date, True
    except Exception as e_git:
        print("Note: Git mirror treasury fetch failed, will try GitHub REST API fallback:", e_git)
        return {}, False


def _utc_iso_to_cairo_date(iso_str):
    try:
        dt = datetime.datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        return (dt + datetime.timedelta(hours=2)).strftime("%Y-%m-%d")
    except Exception:
        return iso_str.split("T")[0]


def _fetch_snapshots_via_github_api(week_start, week_end):
    """Paginated, authenticated GitHub REST API fallback with retry handling."""
    since_dt = (datetime.date.fromisoformat(week_start) - datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    until_dt = (datetime.date.fromisoformat(week_end) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    headers = {"Accept": "application/vnd.github+json"}
    token = get_github_auth_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    try:
        all_commits = []
        for page in range(1, 11):
            url = f"{TREASURY_COMMITS_API}?since={since_dt}T20:00:00Z&until={until_dt}T04:00:00Z&per_page=100&page={page}"
            batch = _http_get_json(url, headers=headers, timeout=12, retries=3)
            if not isinstance(batch, list) or not batch:
                break
            all_commits.extend(batch)
            if len(batch) < 100:
                break

        latest_by_date = {}
        for c in all_commits:
            dt = _utc_iso_to_cairo_date(c["commit"]["author"]["date"])
            if dt not in latest_by_date and week_start <= dt <= week_end:
                latest_by_date[dt] = c["sha"]

        snapshots_by_date = {}
        for dt in sorted(latest_by_date.keys(), reverse=True):
            sha = latest_by_date[dt]
            raw_url = f"{TREASURY_RAW_BASE}/{sha}/data.json"
            try:
                snap_data = _http_get_json(raw_url, timeout=10, retries=2)
                rep_date = str(snap_data.get("reportDate", "")).strip() or dt
                if week_start <= rep_date <= week_end and rep_date not in snapshots_by_date:
                    snapshots_by_date[rep_date] = snap_data
            except Exception as e_snap:
                print(f"Note: error fetching API snapshot for {dt}: {e_snap}")

        return snapshots_by_date, True
    except Exception as e_api:
        print("Note: GitHub REST API commits fetch failed:", e_api)
        return {}, False


def _fetch_live_today_snapshot(week_start, week_end):
    try:
        t_data = _http_get_json(TREASURY_LIVE_URL, timeout=8, retries=2)
        t_rep_date = str(t_data.get("reportDate", "")).strip() or datetime.date.today().strftime("%Y-%m-%d")
        if week_start <= t_rep_date <= week_end:
            return t_rep_date, t_data, True
        return None, None, True
    except Exception as e_live:
        print("Note: live treasury incoming fetch failed:", e_live)
        return None, None, False


def _load_cached_by_date(cache_paths, week_start, week_end, fetched_dates):
    """Load valid cached transactions from previous files for any active-week date not freshly fetched."""
    best_by_date = {}
    for c_path in cache_paths or []:
        if not c_path or not os.path.exists(c_path):
            continue
        try:
            with open(c_path, "r", encoding="utf-8") as f:
                prev_d = json.load(f)
            if not isinstance(prev_d, dict):
                continue
            per_date = {}
            for idx, t in enumerate(prev_d.get("weeklyTreasuryTransactions") or []):
                t_date = str(t.get("date", "")).strip()
                if not t_date or not (week_start <= t_date <= week_end) or t_date in fetched_dates:
                    continue
                t_amt = float(t.get("amount", 0) or 0)
                t_desc = str(t.get("description", "")).strip()
                norm_t = normalize_arabic(t_desc)
                if t_amt <= 0 or not norm_t or is_internal_treasury_tx(norm_t):
                    continue
                t_rcpt = str(t.get("receipt", "")).strip() or f"raw_{t_date}_{idx}"
                t_type = str(t.get("type", "خزينة")).strip() or "خزينة"
                if norm_t in TREASURY_CUSTOMER_ALIASES:
                    t_desc = TREASURY_CUSTOMER_ALIASES[norm_t]
                sig = f"{t_date}_{norm_t}_{t_amt}_{t_rcpt}"
                per_date.setdefault(t_date, []).append((sig, {
                    "receipt": t_rcpt,
                    "amount": t_amt,
                    "description": t_desc,
                    "type": t_type,
                    "date": t_date,
                }))
            for dt, items in per_date.items():
                if len(items) > len(best_by_date.get(dt, [])):
                    best_by_date[dt] = items
        except Exception as e_cached:
            print(f"Note: cached data read ({c_path}): {e_cached}")
    return best_by_date


def assemble_weekly_treasury_transactions(week_start, week_end, cache_paths=None, default_type="خزينة"):
    """
    Assemble all weekly treasury transactions across [week_start, week_end].

    Guarantees past days of the active week are never wiped even when GitHub API fails or only today's live feed succeeds.
    """
    snapshots_by_date, git_ok = _fetch_snapshots_via_git(week_start, week_end)
    api_ok = False
    if not git_ok or not snapshots_by_date:
        api_snapshots, api_ok = _fetch_snapshots_via_github_api(week_start, week_end)
        for dt, snap in api_snapshots.items():
            snapshots_by_date.setdefault(dt, snap)

    live_date, live_data, live_ok = _fetch_live_today_snapshot(week_start, week_end)
    if live_date and live_data is not None:
        snapshots_by_date[live_date] = live_data

    if snapshots_by_date:
        print(f"Discovered {len(snapshots_by_date)} daily treasury snapshots in active week: {sorted(snapshots_by_date.keys())}")

    fetched_dates = set(snapshots_by_date.keys())
    by_date_items = {}
    for dt in sorted(fetched_dates):
        by_date_items[dt] = _parse_snapshot_transactions(
            snapshots_by_date[dt], dt, week_start, week_end, default_type=default_type
        )

    # Always preserve cached active-week days that were not returned by remote fetches
    cached_by_date = _load_cached_by_date(cache_paths, week_start, week_end, fetched_dates)
    if cached_by_date:
        print(f"Preserved {len(cached_by_date)} cached treasury day(s) missing from remote: {sorted(cached_by_date.keys())}")
        for dt, items in cached_by_date.items():
            by_date_items[dt] = items

    all_weekly_tx = []
    seen_tx_sigs = set()
    for dt in sorted(by_date_items.keys()):
        for sig, tx in by_date_items[dt]:
            if sig not in seen_tx_sigs:
                seen_tx_sigs.add(sig)
                all_weekly_tx.append(tx)

    meta = {
        "historyOk": git_ok or api_ok,
        "gitOk": git_ok,
        "apiOk": api_ok,
        "liveOk": live_ok,
        "fetchedDates": sorted(fetched_dates),
        "preservedCacheDates": sorted(cached_by_date.keys()),
    }
    return all_weekly_tx, meta
