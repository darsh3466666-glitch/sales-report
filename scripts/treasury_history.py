#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Shared weekly treasury snapshot fetcher and merger.

A treasury day is republished many times (the treasurer's sheet renews
during the day and a same-date snapshot can come back with DIFFERENT
rows), so a day must never be replaced by its newest snapshot alone.
This module therefore unions EVERY snapshot ever published for a date:

1. Using a shallow bare Git mirror via Git Smart HTTP (zero REST API rate limit, zero pagination caps).
2. Falling back to authenticated, paginated GitHub REST API requests with retries.
3. Merging all snapshots of a date (plus today's live feed, plus the
   previous assembled cache) by (date, amount): for each amount the
   multiplicity is the MAX seen in any single source, and the name comes
   from the NEWEST source carrying that amount — so a corrected name
   (same amount, new spelling, old spelling gone) counts once, while a
   genuinely repeated payment of the same amount counts twice.
   A re-published day can therefore never wipe earlier receipts, and a
   name correction can never double-count them.
4. Snapshots that mostly re-list earlier dates' receipts are filtered
   before merging (_filter_carryover_snapshots): the treasurer's sheet
   keeps the previous day's rows when re-published, so without this
   the week would count them twice (observed 2026-12-05: 46 tx /
   1,977,915 instead of the correct 38 / 1,573,805). A snapshot is
   treated as a carry-over only when more than half its rows (at
   least 2) already appeared on earlier dates — a fresh day whose
   rows merely coincide with an earlier day stays untouched.
"""

from collections import Counter
from functools import lru_cache
import datetime
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.parse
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


_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _default_calendar_week_window():
    """Fallback Wednesday-to-Tuesday window in Cairo time when no open cycle exists."""
    cairo_tz = datetime.timezone(datetime.timedelta(hours=2))
    today = datetime.datetime.now(cairo_tz).date()
    offset = (today.weekday() - 2) % 7
    start_date = today - datetime.timedelta(days=offset)
    end_date = start_date + datetime.timedelta(days=6)
    return start_date.strftime("%Y-%m-%d"), end_date.strftime("%Y-%m-%d")


def _read_firestore_active_cycle_window(repo_root, timeout_sec=5):
    """Read (weekStart, weekEnd) of the open cycle from Firestore cashflow_settings/active_cycle."""
    cfg_path = os.path.join(repo_root, "firebase-applet-config.json")
    if not os.path.exists(cfg_path):
        return None
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        project_id = cfg.get("projectId")
        db_id = urllib.parse.quote(cfg.get("firestoreDatabaseId") or "(default)", safe="")
        if not project_id:
            return None
        url = (
            f"https://firestore.googleapis.com/v1/projects/{urllib.parse.quote(project_id, safe='')}"
            f"/databases/{db_id}/documents/cashflow_settings/active_cycle"
        )
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        fields = payload.get("fields") or {}
        ws = str((fields.get("weekStart") or {}).get("stringValue") or "").strip()[:10]
        we = str((fields.get("weekEnd") or {}).get("stringValue") or "").strip()[:10]
        if _ISO_DATE_RE.match(ws) and _ISO_DATE_RE.match(we) and ws <= we:
            return ws, we
    except Exception as exc:
        print(f"Note: could not read Firestore active_cycle window: {exc}")
    return None


def get_active_cashflow_week_window(cache_paths=None, fallback_fn=None):
    """
    Resolve the authoritative active cashflow week window without automatic rollover.

    Priority:
    1. Live Firestore cashflow_settings/active_cycle (respects manual End Week / open cycle).
    2. Local cached cashflow_data.json files (preserves open cycle even when offline).
    3. Fallback calendar calculator (only when no cycle exists yet).
    """
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    remote_win = _read_firestore_active_cycle_window(repo_root)
    if remote_win:
        return remote_win

    for p in cache_paths or [
        os.path.join(repo_root, "public", "cashflow_data.json"),
        os.path.join(repo_root, "dist", "cashflow_data.json"),
    ]:
        if not p or not os.path.exists(p):
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            ws = str(data.get("weekStart") or "").strip()[:10]
            we = str(data.get("weekEnd") or "").strip()[:10]
            if _ISO_DATE_RE.match(ws) and _ISO_DATE_RE.match(we) and ws <= we:
                return ws, we
        except Exception:
            continue

    return fallback_fn() if callable(fallback_fn) else _default_calendar_week_window()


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

        # Every commit in the window matters: a day is republished many
        # times and each snapshot can carry rows the others lack, so keep
        # ALL of them (oldest first) instead of only the latest per day.
        commits_in_window = []
        for line in log_out.splitlines():
            if "|" not in line:
                continue
            sha, iso = line.split("|", 1)
            dt_local = iso.split("T")[0].strip()
            if pad_start <= dt_local <= pad_end:
                commits_in_window.append((sha.strip(), iso.strip()))
        commits_in_window.reverse()  # git log is newest-first; we want oldest-first

        snapshots_by_date = {}
        for sha, iso in commits_in_window:
            try:
                raw_json = subprocess.check_output(
                    ["git", "-C", mirror_dir, "show", f"{sha}:data.json"],
                    text=True,
                    encoding="utf-8",
                    timeout=8,
                    creationflags=CREATE_NO_WINDOW,
                )
                snap_data = json.loads(raw_json)
                rep_date = str(snap_data.get("reportDate", "")).strip() or iso.split("T")[0]
                if week_start <= rep_date <= week_end:
                    snapshots_by_date.setdefault(rep_date, []).append((iso, snap_data))
            except Exception as e_show:
                print(f"Note: git show error for {sha[:8]}: {e_show}")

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

        # Every commit in the window matters (same reason as the git path):
        # keep ALL snapshots per reportDate, oldest first. Cap the
        # data.json fetches so a very busy window cannot spiral.
        commits_in_window = []
        for c in all_commits:
            dt = _utc_iso_to_cairo_date(c["commit"]["author"]["date"])
            if week_start <= dt <= week_end:
                commits_in_window.append((c["sha"], c["commit"]["author"]["date"]))
        commits_in_window.reverse()  # API lists newest-first; we want oldest-first

        snapshots_by_date = {}
        for sha, author_date in commits_in_window[:200]:
            raw_url = f"{TREASURY_RAW_BASE}/{sha}/data.json"
            try:
                snap_data = _http_get_json(raw_url, timeout=10, retries=2)
                rep_date = str(snap_data.get("reportDate", "")).strip() or _utc_iso_to_cairo_date(author_date)
                if week_start <= rep_date <= week_end:
                    snapshots_by_date.setdefault(rep_date, []).append((author_date, snap_data))
            except Exception as e_snap:
                print(f"Note: error fetching API snapshot for {sha[:8]}: {e_snap}")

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


def _load_cached_by_date(cache_paths, week_start, week_end):
    """Load valid cached transactions from previous files.

    The cache is one more union source for every active-week date (it is
    the only record of rows whose snapshots have already left the remote
    history). It is merged by the same (date, amount) rule as the
    snapshots — never skipped just because a date was freshly fetched.
    """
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
                if not t_date or not (week_start <= t_date <= week_end):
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


def _merge_tx_sources(sources):
    """Union several tx lists for ONE date (oldest source first).

    Receipts carry no stable ids, so a payment is identified by
    (date, amount):
    - its multiplicity is the MAX count seen in any single source: a
      genuinely repeated payment of the same amount survives, while a
      one-off row republished ten times counts once;
    - its description comes from the NEWEST source carrying that
      multiplicity, so a corrected name wins over the old spelling.
    This is what makes a re-published day additive instead of
    destructive, without double-counting name corrections.
    Known limit: an AMOUNT correction (same person, new amount, old
    amount gone) would keep both amounts — unobserved so far; name
    corrections (same amount, new spelling) are the observed case and
    are handled.
    """
    best = {}  # (date, amount) -> (count, [tx, ...])
    for txs in sources:
        per_amount = {}
        for tx in txs:
            key = (str(tx.get("date", "")).strip(), float(tx.get("amount", 0) or 0))
            per_amount.setdefault(key, []).append(tx)
        for key, items in per_amount.items():
            prev = best.get(key)
            # >= : on a tie the newer source wins (corrected name).
            if prev is None or len(items) >= prev[0]:
                best[key] = (len(items), list(items))
    merged = []
    for _key, (_count, items) in best.items():
        merged.extend(items)
    return merged


def _tx_carryover_key(tx):
    """Identity of a receipt for carry-over detection: normalized
    description + amount (date ignored). Generic cash rows all map to
    "نقدي", mirroring the report's own normalization."""
    desc = normalize_arabic(tx.get("description", ""))
    if desc in ("نقدي", "كاش", "عميل نقدي"):
        desc = "نقدي"
    return (desc, float(tx.get("amount", 0) or 0))


def _is_generic_cash_key(key):
    return key[0] == "نقدي"


def _consume_carryover_budget(txs, budget):
    rem = Counter(budget)
    kept = []
    for item in txs:
        k = _tx_carryover_key(item[1])
        if rem[k] > 0:
            rem[k] -= 1
        else:
            kept.append(item)
    return kept


def _strip_carryover_rows(txs, prior_snapshots, prev_day_counts, dt, source_label="snapshot"):
    """Drop carried-over rows using multiset budgets so genuine same-day repeats survive.

    1) Match against individual earlier snapshots (raw or merged): if >=75% of an
       earlier snapshot (len >= 3, or >= 2 with non-cash) OR >50% of `txs` matches,
       subtract ONLY 1 copy per row in that matched earlier snapshot.
    2) Prefix fallback (e.g. when history failed and only a multi-batch merged cache
       exists for the previous day): if a contiguous prefix starting at index 0
       matches `prev_day_counts` (>= 3 rows, or >= 2 with non-cash), drop ONLY that
       prefix while keeping any later rows (including same-amount new receipts).
    """
    if not txs:
        return txs

    tx_counts = Counter(_tx_carryover_key(tx) for _sig, tx in txs)

    best_match = None  # (matched_count, -len(snap), snap_counts)
    for snap in prior_snapshots:
        if len(snap) < 2:
            continue
        snap_counts = Counter(_tx_carryover_key(tx) for _sig, tx in snap)
        matched = sum(min(snap_counts[k], tx_counts[k]) for k in snap_counts)
        if matched < 2:
            continue
        matched_non_cash = sum(
            min(snap_counts[k], tx_counts[k])
            for k in snap_counts
            if not _is_generic_cash_key(k)
        )
        if matched_non_cash == 0 and matched < 3:
            continue
        covers_snap = len(snap) >= 3 and (matched / len(snap)) >= 0.75
        covers_txs = (matched / len(txs)) > 0.5
        if covers_snap or covers_txs:
            cand = (
                1 if covers_snap else 0,
                round(matched / len(snap), 4),
                matched,
                snap_counts,
            )
            if best_match is None or cand[:3] > best_match[:3]:
                best_match = cand

    if best_match is not None:
        kept = _consume_carryover_budget(txs, best_match[3])
        if len(kept) < len(txs):
            print(
                f"Carry-over {source_label} {dt}: dropped {len(txs) - len(kept)} of "
                f"{len(txs)} carried-over rows (matched prior snapshot)"
            )
        return kept

    if prev_day_counts:
        rem = Counter(prev_day_counts)
        prefix_end = 0
        prefix_non_cash = 0
        for _sig, tx in txs:
            k = _tx_carryover_key(tx)
            if rem[k] > 0:
                rem[k] -= 1
                prefix_end += 1
                if not _is_generic_cash_key(k):
                    prefix_non_cash += 1
            else:
                break
        if prefix_end >= 3 or (prefix_end >= 2 and prefix_non_cash >= 1):
            kept = txs[prefix_end:]
            print(
                f"Carry-over {source_label} {dt}: dropped {prefix_end}-row prefix "
                f"already seen on prior day"
            )
            return kept

    return txs


def _filter_carryover_snapshots(parsed_by_date, cached_by_date=None):
    """Drop rows a later snapshot or cache carried over from an earlier date.

    Compares each snapshot/cache on date `dt` against earlier dates' individual
    raw snapshots (plus kept rows) with multiset budgets, so:
    - a genuine new payment today with the same (name, amount) as a carried-over
      row (e.g. Hany Mabrouk paying 50,000 twice) keeps the new copy;
    - carry-over detection still triggers even when new rows push today's total
      past 2x the carried-over prefix (e.g. 8 carried over out of 16+ rows).
    """
    prior_snapshots = []
    last_kept_counts = Counter()
    filtered_snaps = {}
    filtered_cache = {}
    all_dates = sorted(set(parsed_by_date) | set(cached_by_date or {}))
    for dt in all_dates:
        kept_snaps = []
        raw_snaps = parsed_by_date.get(dt, [])
        for txs in raw_snaps:
            kept_snaps.append(
                _strip_carryover_rows(txs, prior_snapshots, last_kept_counts, dt, "snapshot")
            )
        if dt in parsed_by_date:
            filtered_snaps[dt] = kept_snaps

        if cached_by_date and dt in cached_by_date:
            kept_cached = _strip_carryover_rows(
                cached_by_date[dt], prior_snapshots, last_kept_counts, dt, "cache"
            )
            if kept_cached:
                filtered_cache[dt] = kept_cached

        # Record candidate prior snapshots for subsequent dates:
        # 1) the latest raw snapshot of `dt` (exact sheet that the next day carries over)
        # 2) the properly merged kept items of `dt` (if next day only carried over new rows of `dt`)
        day_merged_items = []
        if raw_snaps:
            non_empty_raw = [s for s in raw_snaps if s]
            if non_empty_raw:
                prior_snapshots.append(non_empty_raw[-1])
            merged_kept = _merge_tx_sources([[t for _s, t in ks] for ks in kept_snaps])
            day_merged_items = [(f"{dt}_{i}", t) for i, t in enumerate(merged_kept)]
            if day_merged_items:
                prior_snapshots.append(day_merged_items)
        elif dt in filtered_cache:
            prior_snapshots.append(filtered_cache[dt])
            day_merged_items = filtered_cache[dt]

        if day_merged_items:
            last_kept_counts = Counter(_tx_carryover_key(tx) for _sig, tx in day_merged_items)
    return filtered_snaps, filtered_cache


def assemble_weekly_treasury_transactions(week_start, week_end, cache_paths=None, default_type="خزينة"):
    """
    Assemble all weekly treasury transactions across [week_start, week_end].

    Unions EVERY snapshot ever published for each date (git history, API
    fallback, live feed) plus the previous assembled cache, so a
    re-published day can never wipe earlier receipts and a corrected
    name can never double-count a payment. See _merge_tx_sources.
    Snapshots and cached days that mostly re-list earlier dates' receipts
    are filtered first (_filter_carryover_snapshots), so a re-published
    sheet or previously poisoned cache can never double-count them.
    """
    snapshots_by_date, git_ok = _fetch_snapshots_via_git(week_start, week_end)
    api_ok = False
    if not git_ok or not snapshots_by_date:
        api_snapshots, api_ok = _fetch_snapshots_via_github_api(week_start, week_end)
        for dt, snaps in api_snapshots.items():
            snapshots_by_date.setdefault(dt, []).extend(snaps)
        for dt in snapshots_by_date:
            snapshots_by_date[dt].sort(key=lambda item: item[0])

    live_date, live_data, live_ok = _fetch_live_today_snapshot(week_start, week_end)

    cached_by_date = _load_cached_by_date(cache_paths, week_start, week_end)

    if snapshots_by_date:
        total_snaps = sum(len(v) for v in snapshots_by_date.values())
        print(f"Discovered {total_snaps} treasury snapshots in active week: {sorted(snapshots_by_date.keys())}")

    # Parse every snapshot once, then drop carry-over rows from both snapshots
    # and previous caches before merging.
    parsed_by_date = {}
    for dt in sorted(snapshots_by_date):
        parsed_by_date[dt] = [
            _parse_snapshot_transactions(snap, dt, week_start, week_end, default_type=default_type)
            for _iso, snap in snapshots_by_date[dt]
        ]
    if live_date is not None and live_data is not None:
        parsed_by_date.setdefault(live_date, []).append(
            _parse_snapshot_transactions(live_data, live_date, week_start, week_end, default_type=default_type)
        )
    filtered_by_date, filtered_cached_by_date = _filter_carryover_snapshots(
        parsed_by_date, cached_by_date
    )

    all_weekly_tx = []
    preserved_cache_dates = []
    for dt in sorted(set(filtered_by_date) | set(filtered_cached_by_date)):
        sources = []
        if dt in filtered_cached_by_date:
            sources.append([tx for _sig, tx in filtered_cached_by_date[dt]])
            preserved_cache_dates.append(dt)
        for txs in filtered_by_date.get(dt, []):
            sources.append([tx for _sig, tx in txs])
        merged_dt = _merge_tx_sources(sources)
        # Ensure synthetic receipts never collide across multiple batches of the same day
        seen_real_rcpts = set()
        for seq_idx, tx in enumerate(merged_dt):
            rcpt = str(tx.get("receipt", "") or "").strip()
            is_synth = (not rcpt) or rcpt.startswith("live_") or rcpt.startswith("raw_")
            if is_synth or rcpt in seen_real_rcpts:
                tx["receipt"] = f"live_{dt}_{seq_idx}"
            else:
                seen_real_rcpts.add(rcpt)
        all_weekly_tx.extend(merged_dt)

    if preserved_cache_dates:
        print(f"Merged cached treasury rows for: {sorted(preserved_cache_dates)}")

    meta = {
        "historyOk": git_ok or api_ok,
        "gitOk": git_ok,
        "apiOk": api_ok,
        "liveOk": live_ok,
        "fetchedDates": sorted(snapshots_by_date.keys()),
        "preservedCacheDates": sorted(preserved_cache_dates),
    }
    return all_weekly_tx, meta
