#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Shared weekly treasury snapshot fetcher and merger.

A treasury day's snapshots are chronological versions of the treasurer's
sheet (oldest first), NOT independent additive batches:
- Consecutive versions where most rows survive (unchanged, amount-edited,
  name/type-edited, or with minor deletions) represent evolutions of the
  SAME batch — the newer version replaces the older one, so corrections
  and deletions take effect and obsolete values never come back.
- When the treasurer clears/renews the sheet mid-day and starts a fresh
  batch (old rows disappear and unrelated rows replace them), the earlier
  batch is archived intact and the new batch evolves independently.

Fetching & fallback rules:
1. Shallow bare Git mirror via Git Smart HTTP (no REST rate limit or cap).
2. Authenticated, paginated GitHub REST API fallback.
3. Live feed is treated solely as the newest snapshot version when at
   least as fresh as the latest history commit (never an extra union).
4. Previous assembled cache (`cashflow_data.json`) is used ONLY as a
   fallback for dates missing from fetched history (or to preserve an
   offline prior batch when history fetch fails), never to resurrect
   corrected or deleted rows for dates fetched from history.
5. Carry-over rows copied from earlier dates are stripped per snapshot
   before merging (`_filter_carryover_snapshots`).
"""

from collections import Counter
from functools import lru_cache
import datetime
import json
import os
import re
import shutil
import stat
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
    normalize_arabic("عمر صلاح الكومي"): "الحاج/ عمرو صلاح الكومي",
    normalize_arabic("عمرو صلاح الكومي"): "الحاج/ عمرو صلاح الكومي",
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


def _rmtree_force(path):
    """Remove directory tree on Windows even when Git object files are read-only."""
    def _on_err(func, p, _exc_info):
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except Exception:
            pass

    if os.path.exists(path):
        shutil.rmtree(path, onerror=_on_err)


def _fetch_snapshots_via_git(week_start, week_end):
    """Fetch weekly commits & data.json via Git Smart HTTP (bypasses GitHub REST API rate limits)."""
    mirror_dir = os.path.join(tempfile.gettempdir(), "elnour_treasury_dashboard_cache.git")
    since_dt = (datetime.date.fromisoformat(week_start) - datetime.timedelta(days=2)).strftime("%Y-%m-%d")
    pad_start = (datetime.date.fromisoformat(week_start) - datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    pad_end = (datetime.date.fromisoformat(week_end) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    temp_fallback_dir = None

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
                _rmtree_force(mirror_dir)

        if os.path.exists(mirror_dir) and not os.path.exists(os.path.join(mirror_dir, "HEAD")):
            # Stale/locked partial dir could not be removed; use a clean isolated clone dir.
            temp_fallback_dir = tempfile.mkdtemp(prefix="elnour_treasury_clone_")
            mirror_dir = os.path.join(temp_fallback_dir, "mirror.git")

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

        # Every commit in the window matters: keep ALL snapshots per date
        # (oldest first) so sequential batch evolutions and sheet renewals
        # are reconstructed chronologically.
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
                raw_rep = str(snap_data.get("reportDate", "")).strip()
                rep_date = raw_rep if _ISO_DATE_RE.match(raw_rep) else iso.split("T")[0]
                if week_start <= rep_date <= week_end:
                    snapshots_by_date.setdefault(rep_date, []).append((iso, snap_data))
            except Exception as e_show:
                print(f"Note: git show error for {sha[:8]}: {e_show}")

        return snapshots_by_date, True
    except Exception as e_git:
        print("Note: Git mirror treasury fetch failed, will try GitHub REST API fallback:", e_git)
        return {}, False
    finally:
        if temp_fallback_dir:
            _rmtree_force(temp_fallback_dir)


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
    """Load valid cached transactions from previous assembled files.

    Prefers the most recently modified cache file for each date (breaking ties by
    `cache_paths` order) rather than picking whichever file happens to have more
    rows, so a corrected/trimmed cache is never overridden by an older file.
    Used only as fallback when snapshot history cannot be fetched for a date.
    """
    existing = []
    for idx, c_path in enumerate(cache_paths or []):
        if not c_path or not os.path.exists(c_path):
            continue
        try:
            mtime = os.path.getmtime(c_path)
        except OSError:
            mtime = 0.0
        existing.append((-mtime, idx, c_path))
    existing.sort()

    best_by_date = {}
    for _neg_mtime, _idx, c_path in existing:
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
                if dt not in best_by_date:
                    best_by_date[dt] = items
        except Exception as e_cached:
            print(f"Note: cached data read ({c_path}): {e_cached}")
    return best_by_date


def _canonical_tx_desc(desc):
    """Canonical normalized customer name (collapsing aliases and generic cash)."""
    nd = normalize_arabic(desc)
    if nd in TREASURY_CUSTOMER_ALIASES:
        nd = normalize_arabic(TREASURY_CUSTOMER_ALIASES[nd])
    if nd in ("نقدي", "كاش", "عميل نقدي"):
        return "نقدي"
    return nd


def _is_authentic_receipt(tx):
    rcpt = str(tx.get("receipt", "") or "").strip()
    return bool(rcpt and not rcpt.startswith("live_") and not rcpt.startswith("raw_"))


def _desc_tokens(c_desc):
    return {w for w in c_desc.split() if len(w) >= 2}


def _is_same_batch_evolution(prev_txs, next_txs):
    """Distinguish same-batch sheet evolution from a sheet renewal (new batch).

    Compares consecutive non-empty snapshots `prev_txs` (len n_P) and `next_txs`
    (len n_C) using 1-to-1 greedy row correspondence in 4 passes:
      Pass 0: Same non-synthetic `receipt` ID (explicit stable identity).
      Pass 1: Exact `(canonical_desc, amount)` match, preferring closest row index.
      Pass 2: Amount edit on same non-cash customer — identical `canonical_desc`
              (not `"نقدي"`) or >= 2 shared tokens of len >= 2, different amount.
      Pass 3: Name/type edit on same `amount` — shared meaningful token (len >= 2),
              or same row index `i == j` when Pass 0/1 already anchored >= 1 row.

    Criterion (`matched` = total matched rows, `non_cash_matched` = matched rows
    where at least one side is non-cash):
      - If `n_C >= n_P` (sheet grew or stayed same size): same batch iff
        `matched / n_P > 0.5` (more than half of the previous batch survived).
      - If `n_C < n_P` (rows shrank): same batch (deletion) iff
        `(matched / n_P > 0.5 and matched / n_C > 0.5)` OR
        `(matched / n_C == 1.0 and matched / n_P >= 0.5 and non_cash_matched >= 1)`
        (allows deleting 1 row from a 2-row named batch while rejecting 10->1 resets).
      - Otherwise: `prev_txs` ended (sheet renewed) and `next_txs` starts a new batch.
    """
    if not prev_txs or not next_txs:
        return False

    p_info = [
        (_canonical_tx_desc(t.get("description", "")), round(float(t.get("amount", 0) or 0), 2))
        for t in prev_txs
    ]
    c_info = [
        (_canonical_tx_desc(t.get("description", "")), round(float(t.get("amount", 0) or 0), 2))
        for t in next_txs
    ]
    p_toks = [_desc_tokens(d) for d, _ in p_info]
    c_toks = [_desc_tokens(d) for d, _ in c_info]

    used_p = set()
    used_c = set()
    anchor_matches = 0
    non_cash_matched = 0

    def _record_match(i, j, is_anchor=False):
        nonlocal anchor_matches, non_cash_matched
        used_p.add(i)
        used_c.add(j)
        if is_anchor:
            anchor_matches += 1
        if p_info[i][0] != "نقدي" or c_info[j][0] != "نقدي":
            non_cash_matched += 1

    # Pass 0: Authentic non-synthetic receipt IDs
    c_by_rcpt = {}
    for j, t in enumerate(next_txs):
        if _is_authentic_receipt(t):
            c_by_rcpt.setdefault(str(t["receipt"]).strip(), []).append(j)
    for i, t in enumerate(prev_txs):
        if not _is_authentic_receipt(t):
            continue
        rcpt = str(t["receipt"]).strip()
        cands = [j for j in c_by_rcpt.get(rcpt, []) if j not in used_c]
        if cands:
            best_j = min(cands, key=lambda j: abs(j - i))
            _record_match(i, best_j, is_anchor=True)

    # Pass 1: Exact (canonical_desc, amount), preferring closest index
    c_by_key = {}
    for j, key in enumerate(c_info):
        if j not in used_c:
            c_by_key.setdefault(key, []).append(j)
    for i, key in enumerate(p_info):
        if i in used_p:
            continue
        cands = [j for j in c_by_key.get(key, []) if j not in used_c]
        if cands:
            best_j = min(cands, key=lambda j: abs(j - i))
            _record_match(i, best_j, is_anchor=True)

    # Pass 2: Same non-cash customer with edited amount
    for i, (pd, _pa) in enumerate(p_info):
        if i in used_p or pd == "نقدي":
            continue
        cands = []
        for j, (cd, _ca) in enumerate(c_info):
            if j in used_c or cd == "نقدي":
                continue
            if cd == pd or len(p_toks[i] & c_toks[j]) >= 2:
                cands.append((0 if cd == pd else 1, abs(j - i), j))
        if cands:
            cands.sort()
            _record_match(i, cands[0][2])

    # Pass 3: Same amount with edited name (shared token or same index with anchor)
    for i, (_pd, pa) in enumerate(p_info):
        if i in used_p:
            continue
        cands = []
        for j, (_cd, ca) in enumerate(c_info):
            if j in used_c or ca != pa:
                continue
            shared_word = bool(p_toks[i] & c_toks[j])
            same_pos_with_anchor = (i == j and anchor_matches >= 1)
            if shared_word or same_pos_with_anchor:
                cands.append((0 if shared_word else 1, abs(j - i), j))
        if cands:
            cands.sort()
            _record_match(i, cands[0][2])

    matched = len(used_p)
    prev_ratio = matched / len(prev_txs)
    curr_ratio = matched / len(next_txs)
    if len(next_txs) >= len(prev_txs):
        return prev_ratio > 0.5
    return (prev_ratio > 0.5 and curr_ratio > 0.5) or (
        curr_ratio == 1.0 and prev_ratio >= 0.5 and non_cash_matched >= 1
    )


def _merge_tx_sources(sources):
    """Resolve chronological snapshot lists for ONE date (oldest first).

    Snapshots of a date are sequential versions of the same sheet, not unionable
    bags:
    - Same-batch evolutions (updates, amount/name/type corrections, deletions)
      replace the active batch with the newer version, so corrected or removed
      rows never reappear.
    - Sheet renewals (unrelated rows replacing the prior batch) archive the
      completed earlier batch intact and start a new active batch.
    Empty snapshots are skipped so transient clears or 100%-carried-over frames
    do not split an ongoing batch.
    """
    non_empty = [[dict(tx) for tx in s] for s in sources if s]
    if not non_empty:
        return []
    archived = []
    current_batch = non_empty[0]
    for nxt in non_empty[1:]:
        if _is_same_batch_evolution(current_batch, nxt):
            current_batch = nxt
        else:
            archived.extend(current_batch)
            current_batch = nxt
    return archived + current_batch


def _merge_cache_with_live(cached_txs, live_txs):
    """Reconcile cached day rows with `live_txs` ONLY when history fetch failed.

    - If `live_txs` evolves the entire cache (single batch or polluted cache),
      `live_txs` replaces it cleanly.
    - If the cache already holds `[earlier_batch..., latest_batch]` and `live_txs`
      evolves `latest_batch` (suffix of len >= 2), preserve `earlier_batch` and
      replace `latest_batch` with `live_txs`.
    - Otherwise treat `live_txs` as a new renewed batch after `cached_txs`.
    Returns `(merged_txs, used_cache)`.
    """
    if not live_txs:
        return [dict(tx) for tx in cached_txs], bool(cached_txs)
    if not cached_txs:
        return [dict(tx) for tx in live_txs], False
    if _is_same_batch_evolution(cached_txs, live_txs):
        return [dict(tx) for tx in live_txs], False
    for split_idx in range(1, max(1, len(cached_txs) - 1)):
        suffix = cached_txs[split_idx:]
        if len(suffix) >= 2 and _is_same_batch_evolution(suffix, live_txs):
            return [dict(tx) for tx in cached_txs[:split_idx]] + [dict(tx) for tx in live_txs], True
    return [dict(tx) for tx in cached_txs] + [dict(tx) for tx in live_txs], True


def _snapshot_updated_key(snap_data, fallback_iso=""):
    """Extract comparable YYYY-MM-DDTHH:MM:SS timestamp from snapshot metadata."""
    raw = str((snap_data or {}).get("lastUpdated", "") or "").strip()
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})", raw)
    if m:
        return f"{m.group(1)}T{m.group(2)}"
    m_fb = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})", str(fallback_iso or "").strip())
    return f"{m_fb.group(1)}T{m_fb.group(2)}" if m_fb else ""


def _tx_carryover_key(tx):
    """Identity of a receipt for carry-over detection: canonical
    description + amount (date ignored). Generic cash rows all map to
    "نقدي", mirroring the report's own normalization."""
    return (_canonical_tx_desc(tx.get("description", "")), float(tx.get("amount", 0) or 0))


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


def is_treasury_pull_deferred_until_end_week(week_end, today=None):
    """Return True when today (Cairo time) is past the active cycle's week_end (e.g. Wednesday before End Week)."""
    we = str(week_end or "").strip()[:10]
    if not _ISO_DATE_RE.match(we):
        return False
    if today is None:
        cairo_tz = datetime.timezone(datetime.timedelta(hours=2))
        today_str = datetime.datetime.now(cairo_tz).date().strftime("%Y-%m-%d")
    elif isinstance(today, (datetime.datetime, datetime.date)):
        today_str = today.strftime("%Y-%m-%d")
    else:
        today_str = str(today).strip()[:10]
    return bool(_ISO_DATE_RE.match(today_str) and today_str > we)


def assemble_weekly_treasury_transactions(
    week_start,
    week_end,
    cache_paths=None,
    default_type="خزينة",
    defer_after_week_end=False,
):
    """
    Assemble all weekly treasury transactions across [week_start, week_end].

    Processes each fetched date's snapshots in chronological order as sequential
    versions of the sheet (not a blind union): corrections/deletions replace the
    prior version of the same batch, while mid-day sheet renewals preserve the
    earlier batch and start a fresh batch. Live feed is appended only when at
    least as recent as the latest fetched history snapshot; previous assembled
    cache is used strictly as a fallback for dates whose fetch failed.
    Carry-over rows from earlier dates are stripped first (_filter_carryover_snapshots).

    When `defer_after_week_end=True` and today (Cairo time) is past `week_end`
    (e.g. Wednesday morning before "إنهاء وبدء أسبوع جديد"), skip remote treasury
    fetches and return cached transactions for [week_start, week_end] unchanged.
    """
    if defer_after_week_end and is_treasury_pull_deferred_until_end_week(week_end):
        cached_by_date = _load_cached_by_date(cache_paths, week_start, week_end)
        all_cached_tx = []
        for dt in sorted(cached_by_date):
            all_cached_tx.extend(dict(tx) for _sig, tx in cached_by_date[dt])
        print(
            f"Treasury pull deferred until previous week is ended "
            f"(active weekEnd={week_end}); preserving {len(all_cached_tx)} cached transactions."
        )
        return all_cached_tx, {
            "historyOk": False,
            "gitOk": False,
            "apiOk": False,
            "liveOk": False,
            "deferredAfterWeekEnd": True,
            "fetchedDates": [],
            "preservedCacheDates": sorted(cached_by_date.keys()),
        }

    snapshots_by_date, git_ok = _fetch_snapshots_via_git(week_start, week_end)
    api_ok = False
    if not git_ok or not snapshots_by_date:
        api_snapshots, api_ok = _fetch_snapshots_via_github_api(week_start, week_end)
        for dt, snaps in api_snapshots.items():
            snapshots_by_date.setdefault(dt, []).extend(snaps)
        for dt in snapshots_by_date:
            snapshots_by_date[dt].sort(key=lambda item: item[0])

    history_ok = git_ok or api_ok
    live_date, live_data, live_ok = _fetch_live_today_snapshot(week_start, week_end)

    cached_by_date = _load_cached_by_date(cache_paths, week_start, week_end)

    if snapshots_by_date:
        total_snaps = sum(len(v) for v in snapshots_by_date.values())
        print(f"Discovered {total_snaps} treasury snapshots in active week: {sorted(snapshots_by_date.keys())}")

    # Parse every snapshot once; live feed is only appended when newer than (or
    # missing from) snapshot history so stale CDN cache never reverts a commit.
    parsed_by_date = {}
    history_dates = set(snapshots_by_date.keys())
    for dt in sorted(snapshots_by_date):
        parsed_by_date[dt] = [
            _parse_snapshot_transactions(snap, dt, week_start, week_end, default_type=default_type)
            for _iso, snap in snapshots_by_date[dt]
        ]

    live_used = False
    if live_date is not None and live_data is not None:
        if live_date in snapshots_by_date and snapshots_by_date[live_date]:
            last_iso, last_snap = snapshots_by_date[live_date][-1]
            live_upd = _snapshot_updated_key(live_data)
            hist_upd = _snapshot_updated_key(last_snap, last_iso)
            if not (live_upd and hist_upd and live_upd <= hist_upd):
                parsed_by_date[live_date].append(
                    _parse_snapshot_transactions(live_data, live_date, week_start, week_end, default_type=default_type)
                )
                live_used = True
        else:
            parsed_by_date[live_date] = [
                _parse_snapshot_transactions(live_data, live_date, week_start, week_end, default_type=default_type)
            ]
            live_used = True

    # Cache is NOT a source of truth for dates successfully fetched from history
    # (prevents poisoned/pre-correction cache rows from returning). Keep cache only
    # for dates absent from fetched history (or for offline live-only reconciliation).
    eligible_cache = {}
    for dt, items in cached_by_date.items():
        if dt in history_dates:
            continue
        if dt == live_date and live_used and history_ok:
            continue
        eligible_cache[dt] = items

    filtered_by_date, filtered_cached_by_date = _filter_carryover_snapshots(
        parsed_by_date, eligible_cache
    )

    all_weekly_tx = []
    preserved_cache_dates = []
    for dt in sorted(set(filtered_by_date) | set(filtered_cached_by_date)):
        if dt in history_dates:
            merged_dt = _merge_tx_sources(
                [[tx for _sig, tx in txs] for txs in filtered_by_date.get(dt, [])]
            )
        elif dt == live_date and live_used:
            live_txs = [tx for _sig, tx in (filtered_by_date.get(dt) or [[]])[0]]
            if not history_ok and dt in filtered_cached_by_date:
                cached_txs = [tx for _sig, tx in filtered_cached_by_date[dt]]
                merged_dt, used_cache = _merge_cache_with_live(cached_txs, live_txs)
                if used_cache:
                    preserved_cache_dates.append(dt)
            else:
                merged_dt = live_txs
        elif dt in filtered_cached_by_date:
            merged_dt = [dict(tx) for _sig, tx in filtered_cached_by_date[dt]]
            preserved_cache_dates.append(dt)
        else:
            merged_dt = []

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

    all_weekly_tx = _apply_treasury_corrections(all_weekly_tx, week_start, week_end)

    if preserved_cache_dates:
        print(f"Used fallback cached treasury rows for: {sorted(preserved_cache_dates)}")

    meta = {
        "historyOk": history_ok,
        "gitOk": git_ok,
        "apiOk": api_ok,
        "liveOk": live_ok,
        "fetchedDates": sorted(snapshots_by_date.keys()),
        "preservedCacheDates": sorted(preserved_cache_dates),
    }
    return all_weekly_tx, meta


def _apply_treasury_corrections(all_weekly_tx, week_start, week_end):
    """Apply verified voucher corrections/additions missing from treasury-dashboard snapshots."""
    # Snapshot name corrections verified by Mostafa on 2027-01-02: treasury
    # wrote these three names wrong in the 2026-12-30..2027-01-05 week.
    # Scoped to the exact date+amount+wrong name; not a general alias.
    if week_start <= "2026-12-30" and week_end >= "2027-01-02":
        snapshot_name_fixes = [
            ("2026-12-30", 200000.0, "هليل عبدالحميد", "هليل عبدالحليم"),
            ("2026-12-30", 18120.0, "احمد عيد الدوليه", "احمد عيد"),
            ("2027-01-02", 64450.0, "محمود يوسيف", "محمود يوسف (طريق اسيوط)"),
        ]
        for fix_date, fix_amount, wrong_name, right_name in snapshot_name_fixes:
            for tx in all_weekly_tx:
                if tx.get("date") != fix_date:
                    continue
                if abs(float(tx.get("amount", 0) or 0) - fix_amount) >= 0.01:
                    continue
                if normalize_arabic(tx.get("description", "")) == normalize_arabic(wrong_name):
                    tx["description"] = right_name
                    break

    if not (week_start <= "2026-12-13" <= week_end):
        return all_weekly_tx

    has_adham = False
    has_abu_zaid = False
    has_gomaa_6200 = False
    for tx in all_weekly_tx:
        if tx.get("date") != "2026-12-13":
            continue
        nd = normalize_arabic(tx.get("description", ""))
        amt = float(tx.get("amount", 0) or 0)
        if "ادهم" in nd and "عباس" in nd and abs(amt - 39400.0) < 0.01:
            has_adham = True
        elif "محمود" in nd and "ابو زيد" in nd and abs(amt - 5000.0) < 0.01:
            has_abu_zaid = True
        elif "جمعه" in nd and "محمد" in nd and abs(amt - 6200.0) < 0.01:
            has_gomaa_6200 = True

    if not has_gomaa_6200:
        for tx in all_weekly_tx:
            if tx.get("date") != "2026-12-13":
                continue
            nd = normalize_arabic(tx.get("description", ""))
            amt = float(tx.get("amount", 0) or 0)
            if "جمعه" in nd and "محمد" in nd and abs(amt - 620.0) < 0.01:
                tx["amount"] = 6200.0
                tx["description"] = "جمعه محمد عبد الحميد (سرسنا)"
                break

    if not has_adham:
        all_weekly_tx.append({
            "receipt": "K4185",
            "amount": 39400.0,
            "description": "ادهم عباس (طريق اسيوط)",
            "type": "كاش",
            "date": "2026-12-13",
        })

    if not has_abu_zaid:
        all_weekly_tx.append({
            "receipt": "K4186",
            "amount": 5000.0,
            "description": "محمود ابو زيد - الهداهده",
            "type": "اتصالات كاش",
            "date": "2026-12-13",
        })

    return all_weekly_tx
