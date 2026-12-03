#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
source_db_indexer.py — فهرس SQLite محلي للقراءة فقط لملفات الإكسيل المصدرية المراقبة.

الميزات:
- يراقب فقط الملفات النشطة في sales_watcher.py (مع تجاهل ملفات القفل ~$*.xlsx).
- استقرار كامل على ويندوز: PRAGMA journal_mode=WAL + Debounce ثانيتان + نسخة مؤقتة
  من ملف الإكسيل قبل القراءة لمنع PermissionError أثناء فتح الملف في Excel.
- يبني جدولين متكاملين:
  1) source_rows: للبحث المباشر بـ 0 توكنز (/source-db/search) بالعميل/الصنف/التاريخ.
  2) جداول SQL لكل شيت (_meta_sheets) للاستعلام التحليلي عبر SELECT مقيد بـ LIMIT 200 وTimeout 3 ثواني.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
from typing import Any

import openpyxl

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX_DIR = os.path.join(REPO_DIR, ".source_index")
DB_PATH = os.path.join(INDEX_DIR, "source_files.db")

DEBOUNCE_SECONDS = 2.0
SQL_TIMEOUT_SECONDS = 3.0
MAX_SQL_LIMIT = 200

SALES_WATCHED_FILES = [
    r"D:\Mostafa Ibrahim\شيت تحصيل.xlsm",
    r"D:\Mostafa Ibrahim\بيان اسعار فواتير اليوم\فواتير اليوم.xlsx",
    r"D:\Mostafa Ibrahim\جرد يومي\تقارير  ارصدة المخازن.xlsx",
    r"D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي .xlsx",
    r"D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي.xlsx",
]

INVENTORY_DIRS = [
    (
        r"D:\Mostafa Ibrahim\جرد يومي",
        ["ارصدة", "المخازن"],
        r"D:\Mostafa Ibrahim\جرد يومي\تقارير  ارصدة المخازن.xlsx",
    ),
    (
        r"D:\Mostafa Ibrahim\آخر فاتورة للعميل_files",
        ["فاتورة"],
        r"D:\Mostafa Ibrahim\آخر فاتورة للعميل_files\اخر فاتورة لعميل.xlsx",
    ),
    (
        r"D:\Mostafa Ibrahim\جرد يومي",
        ["حركة", "تفصيلي"],
        r"D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي .xlsx",
    ),
]

_WRITE_LOCK = threading.Lock()
_TASHKEEL_RE = re.compile(r"[\u064B-\u065F\u0670]")
_WHITESPACE_RE = re.compile(r"\s+")
_ISO_DATE_RE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
_SLASH_DATE_RE = re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b")
_FORBIDDEN_SQL_RE = re.compile(
    r"\b(ATTACH|DETACH|PRAGMA|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|LOAD_EXTENSION)\b",
    re.IGNORECASE,
)
_TRAILING_LIMIT_RE = re.compile(r"\bLIMIT\s+(\d+)(?:\s+OFFSET\s+\d+)?\s*$", re.IGNORECASE)


def normalize_arabic_text(value: Any) -> str:
    """Normalizes Arabic text for accent/alef/ta-marbuta-insensitive matching."""
    if value is None:
        return ""
    s = str(value).strip().lower()
    if not s:
        return ""
    s = _TASHKEEL_RE.sub("", s)
    s = s.replace("أ", "ا").replace("إ", "ا").replace("آ", "ا")
    s = s.replace("ة", "ه").replace("ى", "ي")
    s = s.replace("ذ", "ز").replace("ظ", "ض")
    s = _WHITESPACE_RE.sub(" ", s)
    return s.strip()


def _is_valid_excel_path(path: str | None) -> bool:
    if not path:
        return False
    base = os.path.basename(path)
    if base.startswith("~$") or base.startswith("."):
        return False
    return base.lower().endswith((".xlsx", ".xlsm", ".xls")) and os.path.exists(path)


def _find_latest_file(directory: str, keywords: list[str], default_path: str | None) -> str | None:
    candidates: list[str] = []
    if os.path.exists(directory):
        try:
            for fname in os.listdir(directory):
                if fname.startswith("~$") or not fname.lower().endswith((".xlsx", ".xlsm", ".xls")):
                    continue
                if all(kw in fname for kw in keywords):
                    candidates.append(os.path.join(directory, fname))
        except Exception:
            pass
    if default_path and _is_valid_excel_path(default_path) and default_path not in candidates:
        candidates.append(default_path)
    if not candidates:
        return default_path if _is_valid_excel_path(default_path) else None
    return max(candidates, key=lambda p: os.path.getmtime(p))


def get_watched_source_files() -> list[str]:
    """Returns deduplicated list of existing watched Excel source files (ignoring ~$ temps)."""
    raw_paths: list[str | None] = list(SALES_WATCHED_FILES)
    for directory, keywords, default_p in INVENTORY_DIRS:
        raw_paths.append(_find_latest_file(directory, keywords, default_p))

    seen: set[str] = set()
    result: list[str] = []
    for p in raw_paths:
        if not _is_valid_excel_path(p):
            continue
        assert p is not None
        norm = os.path.normcase(os.path.abspath(p))
        if norm in seen:
            continue
        seen.add(norm)
        result.append(os.path.abspath(p))
    return result


def _make_file_key(file_path: str) -> str:
    return hashlib.sha1(os.path.normcase(os.path.abspath(file_path)).encode("utf-8")).hexdigest()[:12]


def _make_sheet_table_name(file_path: str, sheet_name: str, used_names: set[str]) -> str:
    base_name = os.path.splitext(os.path.basename(file_path))[0]
    raw_slug = re.sub(r"[^0-9a-zA-Z_\u0600-\u06FF]+", "_", f"{base_name}_{sheet_name}").strip("_")
    ascii_hint = re.sub(r"[^0-9a-zA-Z_]+", "", raw_slug)[:24].strip("_")
    digest = hashlib.sha1(f"{os.path.normcase(file_path)}::{sheet_name}".encode("utf-8")).hexdigest()[:8]
    candidate = f"s_{ascii_hint}_{digest}" if ascii_hint else f"s_{digest}"
    idx = 2
    final_name = candidate
    while final_name in used_names:
        final_name = f"{candidate}_{idx}"
        idx += 1
    used_names.add(final_name)
    return final_name


def _format_cell_value(val: Any) -> Any:
    if val is None:
        return None
    if isinstance(val, bool):
        return int(val)
    if isinstance(val, datetime.datetime):
        if val.hour == 0 and val.minute == 0 and val.second == 0:
            return val.strftime("%Y-%m-%d")
        return val.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(val, datetime.date):
        return val.strftime("%Y-%m-%d")
    if isinstance(val, datetime.time):
        return val.strftime("%H:%M:%S")
    if isinstance(val, (int, float)):
        return val
    return str(val).strip()


def _extract_date_iso(val: Any) -> str:
    if isinstance(val, (datetime.datetime, datetime.date)):
        return val.strftime("%Y-%m-%d")
    s = str(val or "").strip()
    if not s:
        return ""
    m = _ISO_DATE_RE.search(s)
    if m:
        return m.group(1)
    m2 = _SLASH_DATE_RE.search(s)
    if m2:
        d, mo, y = int(m2.group(1)), int(m2.group(2)), int(m2.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    return ""


def _detect_header_row(preview_rows: list[tuple[Any, ...]]) -> tuple[int, list[str]]:
    """Finds the best header row in the first 10 rows and returns (1-based header_row_idx, headers)."""
    best_idx = 0
    best_score = -1
    for idx, row in enumerate(preview_rows):
        non_empty = [c for c in row if c is not None and str(c).strip() != ""]
        if len(non_empty) < 2:
            continue
        joined = " ".join(str(c) for c in non_empty[:3]).lower()
        if "print date" in joined:
            continue
        str_cells = sum(1 for c in non_empty if isinstance(c, str))
        score = str_cells * 10 + len(non_empty)
        if score > best_score:
            best_score = score
            best_idx = idx

    raw_header = list(preview_rows[best_idx]) if preview_rows else []
    # Trim trailing empty header columns while keeping any column that has data below
    last_col = 0
    for r in preview_rows:
        for col_i, val in enumerate(r):
            if val is not None and str(val).strip() != "":
                last_col = max(last_col, col_i + 1)
    col_count = max(last_col, len(raw_header))

    headers: list[str] = []
    seen_headers: dict[str, int] = {}
    for col_i in range(col_count):
        raw = raw_header[col_i] if col_i < len(raw_header) else None
        clean = str(raw).strip() if raw is not None else ""
        clean = re.sub(r'["\r\n\t]+', " ", clean).strip()
        if not clean:
            clean = f"عمود_{col_i + 1}"
        count = seen_headers.get(clean, 0) + 1
        seen_headers[clean] = count
        if count > 1:
            clean = f"{clean}_{count}"
        headers.append(clean)

    return best_idx + 1, headers


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS _meta_files (
            file_key TEXT PRIMARY KEY,
            file_name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            file_mtime REAL NOT NULL,
            indexed_at TEXT NOT NULL,
            sheet_count INTEGER NOT NULL,
            total_rows INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS _meta_sheets (
            table_name TEXT PRIMARY KEY,
            file_key TEXT NOT NULL,
            file_name TEXT NOT NULL,
            sheet_name TEXT NOT NULL,
            header_row INTEGER NOT NULL,
            columns_json TEXT NOT NULL,
            row_count INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS source_rows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_key TEXT NOT NULL,
            file_name TEXT NOT NULL,
            sheet_name TEXT NOT NULL,
            table_name TEXT NOT NULL,
            row_num INTEGER NOT NULL,
            date_iso TEXT NOT NULL DEFAULT '',
            customer_text TEXT NOT NULL DEFAULT '',
            item_text TEXT NOT NULL DEFAULT '',
            search_text TEXT NOT NULL,
            search_norm TEXT NOT NULL,
            row_json TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_source_rows_file_key ON source_rows(file_key);
        CREATE INDEX IF NOT EXISTS idx_source_rows_date_iso ON source_rows(date_iso);
        CREATE INDEX IF NOT EXISTS idx_source_rows_table_name ON source_rows(table_name);
        """
    )


def _wait_for_debounce(file_path: str, debounce_seconds: float = DEBOUNCE_SECONDS) -> float:
    """Waits until file mtime stops changing for debounce_seconds (max ~6s)."""
    deadline = time.time() + 6.0
    last_mtime = os.path.getmtime(file_path)
    while time.time() < deadline:
        age = time.time() - last_mtime
        if age >= debounce_seconds:
            break
        time.sleep(min(0.4, debounce_seconds - age + 0.05))
        if not os.path.exists(file_path):
            break
        cur_mtime = os.path.getmtime(file_path)
        if abs(cur_mtime - last_mtime) > 0.001:
            last_mtime = cur_mtime
    return last_mtime


def _copy_to_temp_and_open(file_path: str, tmp_dir: str) -> tuple[str, openpyxl.Workbook]:
    """Copies Excel file to temp dir with retry so open Excel workbooks never trigger PermissionError."""
    tmp_path = os.path.join(tmp_dir, os.path.basename(file_path))
    last_err: Exception | None = None
    for attempt in range(4):
        try:
            shutil.copy2(file_path, tmp_path)
            wb = openpyxl.load_workbook(tmp_path, read_only=True, data_only=True)
            return tmp_path, wb
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.5 * (attempt + 1))
        except Exception as exc:
            last_err = exc
            if attempt >= 2:
                raise
            time.sleep(0.4)
    raise PermissionError(f"Failed copying {file_path} after retries: {last_err}")


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _index_single_file(conn: sqlite3.Connection, file_path: str, file_mtime: float) -> tuple[int, int]:
    file_key = _make_file_key(file_path)
    file_name = os.path.basename(file_path)
    indexed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()

    with tempfile.TemporaryDirectory(prefix="src_idx_") as tmp_dir:
        _, wb = _copy_to_temp_and_open(file_path, tmp_dir)
        try:
            existing_tables = [
                r[0]
                for r in conn.execute(
                    "SELECT table_name FROM _meta_sheets WHERE file_key = ?", (file_key,)
                ).fetchall()
            ]
            used_names = {
                r[0]
                for r in conn.execute(
                    "SELECT table_name FROM _meta_sheets WHERE file_key != ?", (file_key,)
                ).fetchall()
            }

            with conn:
                for old_tbl in existing_tables:
                    conn.execute(f"DROP TABLE IF EXISTS {_quote_ident(old_tbl)}")
                conn.execute("DELETE FROM _meta_sheets WHERE file_key = ?", (file_key,))
                conn.execute("DELETE FROM source_rows WHERE file_key = ?", (file_key,))

                total_rows_for_file = 0
                sheet_count = 0

                for sheet_name in wb.sheetnames:
                    ws = wb[sheet_name]
                    row_iter = ws.iter_rows(values_only=True)
                    preview: list[tuple[Any, ...]] = []
                    for _ in range(10):
                        try:
                            preview.append(next(row_iter))
                        except StopIteration:
                            break
                    if not preview:
                        continue

                    header_row_1based, headers = _detect_header_row(preview)
                    if not headers:
                        continue

                    table_name = _make_sheet_table_name(file_path, sheet_name, used_names)
                    col_defs = ", ".join(f"{_quote_ident(h)}" for h in headers)
                    conn.execute(
                        f"CREATE TABLE {_quote_ident(table_name)} (row_num INTEGER NOT NULL, {col_defs})"
                    )

                    cust_cols = {
                        i for i, h in enumerate(headers) if any(k in h for k in ("عميل", "مورد", "بيان", "الجهة"))
                    }
                    item_cols = {
                        i for i, h in enumerate(headers) if any(k in h for k in ("صنف", "الصنف", "مجموعة", "المجموعة"))
                    }
                    date_cols = {
                        i for i, h in enumerate(headers) if any(k in h.lower() for k in ("تاريخ", "موعد", "date"))
                    }

                    insert_sheet_sql = (
                        f"INSERT INTO {_quote_ident(table_name)} (row_num, {col_defs}) "
                        f"VALUES ({', '.join(['?'] * (len(headers) + 1))})"
                    )
                    insert_search_sql = (
                        "INSERT INTO source_rows "
                        "(file_key, file_name, sheet_name, table_name, row_num, date_iso, customer_text, item_text, search_text, search_norm, row_json) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    )

                    sheet_batch: list[tuple[Any, ...]] = []
                    search_batch: list[tuple[Any, ...]] = []
                    sheet_row_count = 0

                    def process_row(row_idx_1based: int, raw_row: tuple[Any, ...]) -> None:
                        nonlocal sheet_row_count
                        values: list[Any] = []
                        has_any = False
                        row_dict: dict[str, Any] = {}
                        date_iso = ""
                        cust_parts: list[str] = []
                        item_parts: list[str] = []
                        text_parts: list[str] = []

                        for col_i, h in enumerate(headers):
                            raw_val = raw_row[col_i] if col_i < len(raw_row) else None
                            formatted = _format_cell_value(raw_val)
                            values.append(formatted)
                            if formatted is not None and str(formatted) != "":
                                has_any = True
                                row_dict[h] = formatted
                                s_val = str(formatted)
                                text_parts.append(s_val)
                                if not date_iso and (col_i in date_cols or isinstance(raw_val, (datetime.datetime, datetime.date))):
                                    date_iso = _extract_date_iso(raw_val)
                                if col_i in cust_cols:
                                    cust_parts.append(s_val)
                                if col_i in item_cols:
                                    item_parts.append(s_val)

                        if not has_any:
                            return

                        sheet_batch.append((row_idx_1based, *values))
                        search_text = " | ".join(text_parts)
                        search_batch.append(
                            (
                                file_key,
                                file_name,
                                sheet_name,
                                table_name,
                                row_idx_1based,
                                date_iso,
                                " | ".join(cust_parts),
                                " | ".join(item_parts),
                                search_text,
                                normalize_arabic_text(search_text),
                                json.dumps(row_dict, ensure_ascii=False),
                            )
                        )
                        sheet_row_count += 1

                    for idx_0, raw_row in enumerate(preview):
                        if idx_0 + 1 > header_row_1based:
                            process_row(idx_0 + 1, raw_row)

                    row_num_cursor = len(preview)
                    for raw_row in row_iter:
                        row_num_cursor += 1
                        process_row(row_num_cursor, raw_row)
                        if len(sheet_batch) >= 2000:
                            conn.executemany(insert_sheet_sql, sheet_batch)
                            conn.executemany(insert_search_sql, search_batch)
                            sheet_batch.clear()
                            search_batch.clear()

                    if sheet_batch:
                        conn.executemany(insert_sheet_sql, sheet_batch)
                        conn.executemany(insert_search_sql, search_batch)

                    conn.execute(
                        """
                        INSERT INTO _meta_sheets (table_name, file_key, file_name, sheet_name, header_row, columns_json, row_count)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            table_name,
                            file_key,
                            file_name,
                            sheet_name,
                            header_row_1based,
                            json.dumps(headers, ensure_ascii=False),
                            sheet_row_count,
                        ),
                    )
                    total_rows_for_file += sheet_row_count
                    sheet_count += 1

                conn.execute(
                    """
                    INSERT OR REPLACE INTO _meta_files
                    (file_key, file_name, file_path, file_mtime, indexed_at, sheet_count, total_rows)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        file_key,
                        file_name,
                        file_path,
                        file_mtime,
                        indexed_at,
                        sheet_count,
                        total_rows_for_file,
                    ),
                )
            return sheet_count, total_rows_for_file
        finally:
            wb.close()


def sync_source_index(force: bool = False, db_path: str = DB_PATH) -> dict[str, Any]:
    """Incrementally indexes any changed watched source Excel files into SQLite (WAL)."""
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    files = get_watched_source_files()
    summary: dict[str, Any] = {"checked": len(files), "updated": [], "skipped": 0, "errors": []}

    with _WRITE_LOCK:
        conn = sqlite3.connect(db_path, timeout=5.0)
        try:
            _ensure_schema(conn)
            existing_meta = {
                row[0]: row[1]
                for row in conn.execute("SELECT file_key, file_mtime FROM _meta_files").fetchall()
            }

            for fpath in files:
                fkey = _make_file_key(fpath)
                try:
                    cur_mtime = os.path.getmtime(fpath)
                except OSError as exc:
                    summary["errors"].append({"file": fpath, "error": str(exc)})
                    continue

                prev_mtime = existing_meta.get(fkey)
                if not force and prev_mtime is not None and abs(float(prev_mtime) - cur_mtime) <= 0.01:
                    summary["skipped"] += 1
                    continue

                settled_mtime = _wait_for_debounce(fpath, DEBOUNCE_SECONDS)
                try:
                    sheets, rows = _index_single_file(conn, fpath, settled_mtime)
                    summary["updated"].append(
                        {"file": os.path.basename(fpath), "sheets": sheets, "rows": rows}
                    )
                except Exception as exc:
                    summary["errors"].append({"file": os.path.basename(fpath), "error": str(exc)})
        finally:
            conn.close()

    return summary


def _open_readonly_conn(db_path: str = DB_PATH) -> sqlite3.Connection:
    if not os.path.exists(db_path):
        raise FileNotFoundError("Source SQLite index not built yet.")
    uri = f"file:{os.path.abspath(db_path)}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=SQL_TIMEOUT_SECONDS)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 3000")
    return conn


def _attach_timeout(conn: sqlite3.Connection, timeout_seconds: float = SQL_TIMEOUT_SECONDS) -> None:
    deadline = time.monotonic() + timeout_seconds

    def _progress() -> int:
        return 1 if time.monotonic() > deadline else 0

    conn.set_progress_handler(_progress, 10000)


def get_source_db_schema(db_path: str = DB_PATH) -> dict[str, Any]:
    if not os.path.exists(db_path):
        return {"ok": False, "ready": False, "files": [], "tables": [], "error": "Index not built yet"}
    conn = _open_readonly_conn(db_path)
    try:
        files = [
            dict(r)
            for r in conn.execute(
                "SELECT file_key, file_name, file_path, indexed_at, sheet_count, total_rows FROM _meta_files ORDER BY file_name"
            ).fetchall()
        ]
        tables = []
        for r in conn.execute(
            "SELECT table_name, file_name, sheet_name, header_row, columns_json, row_count FROM _meta_sheets ORDER BY file_name, header_row, sheet_name"
        ).fetchall():
            tables.append(
                {
                    "table_name": r["table_name"],
                    "file_name": r["file_name"],
                    "sheet_name": r["sheet_name"],
                    "row_count": r["row_count"],
                    "columns": json.loads(r["columns_json"]),
                }
            )
        return {"ok": True, "ready": True, "files": files, "tables": tables}
    finally:
        conn.close()


def search_source_db(
    q: str = "",
    customer: str = "",
    product: str = "",
    date: str = "",
    table: str = "",
    limit: int = 50,
    db_path: str = DB_PATH,
) -> dict[str, Any]:
    """0-token direct SQLite search across all indexed sheets by customer/product/date/text."""
    if not os.path.exists(db_path):
        return {"ok": False, "ready": False, "count": 0, "rows": [], "error": "Index not built yet"}

    safe_limit = max(1, min(int(limit or 50), MAX_SQL_LIMIT))
    clauses: list[str] = []
    params: list[Any] = []

    def add_norm_tokens(text: str) -> None:
        norm = normalize_arabic_text(text)
        for tok in norm.split():
            if len(tok) >= 2:
                clauses.append("search_norm LIKE ?")
                params.append(f"%{tok}%")

    if customer:
        add_norm_tokens(customer)
    if product:
        add_norm_tokens(product)
    if q:
        add_norm_tokens(q)

    if date:
        clean_date = str(date).strip()
        if re.match(r"^\d{4}-\d{2}-\d{2}$", clean_date) or re.match(r"^\d{4}-\d{2}$", clean_date) or re.match(r"^\d{4}$", clean_date):
            clauses.append("(date_iso LIKE ? OR search_norm LIKE ?)")
            params.extend([f"{clean_date}%", f"%{clean_date}%"])
        else:
            add_norm_tokens(clean_date)

    if table:
        clauses.append("table_name = ?")
        params.append(table.strip())

    if not clauses:
        return {"ok": False, "ready": True, "count": 0, "rows": [], "error": "Missing search criteria"}

    where_sql = " AND ".join(clauses)
    conn = _open_readonly_conn(db_path)
    try:
        _attach_timeout(conn, SQL_TIMEOUT_SECONDS)
        t0 = time.monotonic()
        total_matched = conn.execute(
            f"SELECT COUNT(*) FROM source_rows WHERE {where_sql}", params
        ).fetchone()[0]

        rows_raw = conn.execute(
            f"""
            SELECT file_name, sheet_name, table_name, row_num, date_iso, row_json
            FROM source_rows
            WHERE {where_sql}
            ORDER BY CASE WHEN date_iso != '' THEN 0 ELSE 1 END, date_iso DESC, id DESC
            LIMIT ?
            """,
            [*params, safe_limit],
        ).fetchall()

        rows = []
        for r in rows_raw:
            rows.append(
                {
                    "file_name": r["file_name"],
                    "sheet_name": r["sheet_name"],
                    "table_name": r["table_name"],
                    "row_num": r["row_num"],
                    "date_iso": r["date_iso"],
                    "data": json.loads(r["row_json"]),
                }
            )
        return {
            "ok": True,
            "ready": True,
            "count": len(rows),
            "totalMatched": int(total_matched),
            "truncated": int(total_matched) > len(rows),
            "durationMs": round((time.monotonic() - t0) * 1000, 1),
            "rows": rows,
        }
    finally:
        conn.close()


def validate_readonly_sql(raw_sql: str) -> str:
    """Validates SQL is a single read-only SELECT/WITH statement without ;/ATTACH/PRAGMA, capped at LIMIT 200."""
    sql = str(raw_sql or "").strip()
    if not sql:
        raise ValueError("Empty SQL query.")
    if ";" in sql:
        raise ValueError("Semicolons (;) are forbidden in read-only SQL queries.")
    if "--" in sql or "/*" in sql or "*/" in sql:
        raise ValueError("SQL comments (-- or /* */) are forbidden.")
    if not re.match(r"^(SELECT|WITH)\b", sql, re.IGNORECASE):
        raise ValueError("Only SELECT (or WITH ... SELECT) queries are allowed.")
    forbidden = _FORBIDDEN_SQL_RE.search(sql)
    if forbidden:
        raise ValueError(f"Forbidden SQL keyword: {forbidden.group(1).upper()}")

    m = _TRAILING_LIMIT_RE.search(sql)
    if m:
        requested_limit = int(m.group(1))
        if requested_limit > MAX_SQL_LIMIT:
            sql = sql[: m.start(1)] + str(MAX_SQL_LIMIT) + sql[m.end(1) :]
        return sql

    return f"SELECT * FROM ({sql}) AS _q LIMIT {MAX_SQL_LIMIT}"


def execute_readonly_sql(raw_sql: str, db_path: str = DB_PATH) -> dict[str, Any]:
    """Executes validated read-only SQL with mandatory LIMIT 200 and 3s timeout."""
    safe_sql = validate_readonly_sql(raw_sql)
    conn = _open_readonly_conn(db_path)
    try:
        _attach_timeout(conn, SQL_TIMEOUT_SECONDS)
        t0 = time.monotonic()
        cur = conn.execute(safe_sql)
        fetched = cur.fetchmany(MAX_SQL_LIMIT + 1)
        truncated = len(fetched) > MAX_SQL_LIMIT
        rows_slice = fetched[:MAX_SQL_LIMIT]
        columns = [d[0] for d in (cur.description or [])]
        rows = [dict(zip(columns, tuple(r))) for r in rows_slice]
        return {
            "ok": True,
            "columns": columns,
            "rows": rows,
            "rowCount": len(rows),
            "truncated": truncated,
            "durationMs": round((time.monotonic() - t0) * 1000, 1),
        }
    finally:
        conn.close()


if __name__ == "__main__":
    import sys

    force_flag = "--force" in sys.argv
    res = sync_source_index(force=force_flag)
    print(json.dumps(res, ensure_ascii=False, indent=2))
