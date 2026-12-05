#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
repair_sales_history.py — إصلاح وتوحيد تاريخ المبيعات (من 2026-07-19 حتى اليوم).

يعالج الأعطال المصدرية في public/sales_data.json:
1) إزالة التقريرين الوهميين 2026-07-19 و 2026-07-20 (نسخة من 2026-07-15: M2838-M2844)
   وإعادة بناء أيام 2026-07-19..2026-07-23 من (اخر فاتورة لعميل.xlsx + التحصيلات).
2) إعادة بناء اليوم المفقود 2026-10-10 من (اخر فاتورة لعميل.xlsx + مسدد PDF 10/10).
3) تنظيف اليوم الملوث 2026-10-17 (بقايا أيام أخرى في customers[]/customerProducts[])
   وتنظيف اليوم الملوث 2026-11-07 (فواتير وعملاء 2026-11-08 المدموجون خطأً).
4) سد كافة الفواتير المفقودة بعد 2026-07-19 من اخر فاتورة لعميل.xlsx (بما فيها M4075).
5) وضع updated_at حديث على التقارير المعدلة حتى تتغلب على نسخ IndexedDB/Firestore.

Usage:
  python scripts/repair_sales_history.py --dry-run
  python scripts/repair_sales_history.py --apply
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import shutil
import sys
import tempfile
import uuid
from collections import defaultdict

import openpyxl

if sys.stdout is not None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC_SALES = os.path.join(REPO_DIR, "public", "sales_data.json")
DIST_SALES = os.path.join(REPO_DIR, "dist", "sales_data.json")
PUBLIC_CASHFLOW = os.path.join(REPO_DIR, "public", "cashflow_data.json")
AKHER_FATORA = r"D:\Mostafa Ibrahim\آخر فاتورة للعميل_files\اخر فاتورة لعميل.xlsx"
HARAKA_TAFSILI = r"D:\Mostafa Ibrahim\جرد يومي\تقرير حركة الاصناف تفصيلي .xlsx"
EDARAT_OMALAA = r"D:\Mostafa Ibrahim\عملاء التحويلات الاسبوعية\ادارة العملاء.xlsb.xlsx"
CUST_2025_SUMMARY = r"D:\Mostafa Ibrahim\2025\عملاء 2025\اجمالي عملاء 2025.xlsx"

MIN_START_DATE = "2026-07-19"
FULL_2026_START_DATE = "2026-01-01"
EXCLUDED_CUSTOMERS = ("تصنيع", "عمال", "نقل")

# Mirrored 1:1 with CUSTOMER_IDENTITY_ALIASES in src/lib/treasury-matching.ts
CUSTOMER_IDENTITY_ALIASES = {
    "حسن مصطفي حسن منشاه الامراء": "حسن مصطفى (منشأة الامراء)",
    "سعداوي عبدالجواد صالح نسعود": "سعداوي عبدالجواد (صالح مسعود)",
    "ايمن منصور البحيره ياسر عبدالصمد": "الحاج /ايمن منصور - البحيرة",
}

# Verified collections from official PDFs where Excel snapshot was missing
SEPT_14_COLLECTIONS = {
    "عميل نقدى": (18440.0, 0.0, 0.0),  # 840 + 17600
    "مهندس- حماصة محمد(طريق اسيوط)": (28350.0, 0.0, 0.0),
    "جمعه محمد عزوز(العياط)": (10700.0, 116850.0, 128150.0),
    "احمد سعد (السحابه)": (30000.0, 49445.0, 54705.0),
}

# Verified buyer collections from official PDFs where Excel snapshot was missing/corrupted
OCT_10_COLLECTIONS = {
    "رفعت ابراهيم ابو النور (الشركة)": (1350.0, 0.0, 120.0),
    "عميل نقدى": (24390.0, 0.0, 0.0),  # 8600 + 870 + 800 + 14120
    "جمعه محمود رضوان (ادريس)": (5000.0, 0.0, 5100.0),
    "محمد حنفي(شعبان) طريق اسيوط": (20850.0, 0.0, 0.0),
    "جمعه محمد عزوز(العياط)": (10000.0, 155050.0, 163550.0),
    "حمدي عبد الحميد(سيلا)": (25000.0, 75915.0, 79010.0),
}

NOV_07_COLLECTIONS = {
    "عميل نقدى": 7330.0,  # 4350 + 1280 + 850 + 850
    "ادهم عباس (طريق اسيوط)": 39400.0,
    "علي سيد - الخواجات": 2500.0,
    "عيد احمد عبد الفتاح(ابو السعود)": 50000.0,
    "احمد شعبان (البيضاء)": 20000.0,
}


def normalize_arabic_name(name: str) -> str:
    if not name:
        return ""
    s = str(name)
    for ch in ("\u00A0", "\u200B", "\u200C", "\u200D", "\uFEFF"):
        s = s.replace(ch, " ")
    s = s.replace("ـ", "")
    s = re.sub(r"[()\-–—_/,]+", " ", s).strip()
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"[أإآا]", "ا", s)
    s = s.replace("ة", "ه").replace("ى", "ي")
    s = re.sub(r"عبد\s+", "عبد", s)
    return s


def resolve_customer_identity(name: str | None) -> str:
    raw = str(name or "").strip()
    if not raw:
        return ""
    return CUSTOMER_IDENTITY_ALIASES.get(normalize_arabic_name(raw), raw)


def is_excluded(name: str | None) -> bool:
    if not name:
        return False
    s = str(name).strip()
    return any(ex in s for ex in EXCLUDED_CUSTOMERS)


def is_cash_name(name: str | None) -> bool:
    if not name:
        return False
    n = normalize_arabic_name(name).replace(" ", "")
    return "نقدي" in n or "نقدى" in n or n == "كاش"


def infer_category(product_name: str) -> str:
    if re.search(r"علف|تسمين|بادئ|نامي", product_name):
        return "علف"
    if re.search(r"خام|ذرة|ذره|صويا|ردة|نخالة|نخاله|كسب|رجيع|دي دي", product_name):
        return "خامات"
    if re.search(
        r"فيتامين|املاح|بريمكس|اضافات|مضاد|خميره|حجر|ملح|بيكربونات|ماغنسيوم|رافع",
        product_name,
    ):
        return "إضافات"
    return "أخرى"


def copy_and_load_wb(path: str):
    tmp_dir = tempfile.mkdtemp(prefix="repair_xl_")
    tmp_path = os.path.join(tmp_dir, os.path.basename(path))
    shutil.copy2(path, tmp_path)
    wb = openpyxl.load_workbook(tmp_path, data_only=True, read_only=True)
    return wb, tmp_dir


def load_akher_fatora(min_date: str):
    wb, tmp_dir = copy_and_load_wb(AKHER_FATORA)
    try:
        ws = wb[wb.sheetnames[0]]
        by_date_invs: dict[str, dict[str, dict]] = defaultdict(dict)
        for r in ws.iter_rows(values_only=True):
            if not r or len(r) < 13:
                continue
            inv_no = str(r[12] or "").strip()
            if not inv_no.startswith("M"):
                continue
            dt_raw = r[11]
            if hasattr(dt_raw, "strftime"):
                dt = dt_raw.strftime("%Y-%m-%d")
                iso = dt_raw.strftime("%Y-%m-%dT%H:%M:%S.000Z")
            else:
                dt = str(dt_raw or "")[:10]
                iso = f"{dt}T12:00:00.000Z" if dt else ""
            if not dt or dt < min_date:
                continue
            b = str(r[10] or "")
            m = re.search(r"فاتورة بيع للعميل\s+(.+?)\s+رقم\s+M", b)
            cust = resolve_customer_identity(m.group(1).strip() if m else "")
            if not cust or is_excluded(cust):
                continue
            prod = str(r[1] or "").strip()
            qty = float(r[4] or 0)
            tot = float(r[7] or 0)

            inv = by_date_invs[dt].get(inv_no)
            if inv is None:
                inv = {
                    "invoice_no": inv_no,
                    "invoice_date": iso,
                    "customer_name": cust,
                    "total_amount": 0.0,
                    "lines": [],
                }
                by_date_invs[dt][inv_no] = inv
            inv["total_amount"] += tot
            if prod and not is_excluded(prod):
                inv["lines"].append((prod, qty, tot))
        return by_date_invs
    finally:
        wb.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def load_haraka_qty_map(min_date: str) -> dict[str, float]:
    if not os.path.exists(HARAKA_TAFSILI):
        return {}
    wb, tmp_dir = copy_and_load_wb(HARAKA_TAFSILI)
    try:
        ws = wb[wb.sheetnames[0]]
        qty_by_inv: dict[str, float] = defaultdict(float)
        for r in ws.iter_rows(values_only=True):
            if not r or len(r) < 10:
                continue
            b = str(r[7] or "")
            m = re.search(r"فاتورة بيع للعميل\s+(.+?)\s+رقم\s+(M\d+)", b)
            if not m:
                continue
            cust, inv_no = resolve_customer_identity(m.group(1).strip()), m.group(2).strip()
            if not cust or is_excluded(cust):
                continue
            dt_raw = r[8]
            dt = dt_raw.strftime("%Y-%m-%d") if hasattr(dt_raw, "strftime") else str(dt_raw or "")[:10]
            if not dt or dt < min_date:
                continue
            prod = str(r[1] or "").strip()
            if prod and not is_excluded(prod):
                qty_by_inv[inv_no] += float(r[4] or 0)
        return qty_by_inv
    finally:
        wb.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def load_edarat_sales_and_collections(dates_filter: set[str] | None, min_coll_date: str, max_coll_date: str):
    wb, tmp_dir = copy_and_load_wb(EDARAT_OMALAA)
    try:
        ws_c = wb["التحصيلات"]
        by_date: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        for i, r in enumerate(ws_c.iter_rows(values_only=True)):
            if i == 0 or not r or len(r) < 4:
                continue
            dt_raw = r[1]
            dt = dt_raw.strftime("%Y-%m-%d") if hasattr(dt_raw, "strftime") else ""
            if not dt or dt < min_coll_date or dt > max_coll_date:
                continue
            if dates_filter is not None and dt not in dates_filter:
                continue
            cust = resolve_customer_identity(str(r[2] or "").strip())
            amt = float(r[3] or 0)
            if not cust or amt <= 0 or is_excluded(cust):
                continue
            by_date[dt][cust] += amt

        inv_net_totals: dict[str, float] = {}
        if "المبيعات" in wb.sheetnames:
            ws_s = wb["المبيعات"]
            for i, r in enumerate(ws_s.iter_rows(values_only=True)):
                if i == 0 or not r or len(r) < 4:
                    continue
                no = str(r[0] or "").strip()
                dt_raw = r[1]
                dt = dt_raw.strftime("%Y-%m-%d") if hasattr(dt_raw, "strftime") else ""
                if dt.startswith("2026-") and no.startswith("M"):
                    inv_net_totals[no] = float(r[3] or 0)
        return by_date, inv_net_totals
    finally:
        wb.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def load_2025_closing_balances() -> dict[str, float]:
    if not os.path.exists(CUST_2025_SUMMARY):
        return {}
    wb, tmp_dir = copy_and_load_wb(CUST_2025_SUMMARY)
    try:
        ws = wb["تقرير حسابات العملاء"]
        bals: dict[str, float] = {}
        for i, r in enumerate(ws.iter_rows(values_only=True)):
            if i == 0 or not r or not r[0]:
                continue
            cname = resolve_customer_identity(str(r[0]).strip())
            bals[normalize_arabic_name(cname)] = float(r[3] or 0)
        return bals
    finally:
        wb.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def canonicalize_report_aliases(rep: dict) -> None:
    """Apply CUSTOMER_IDENTITY_ALIASES cleanly across customers, customerProducts, and invoices."""
    for inv in rep.get("invoices", []):
        if inv.get("customer_name"):
            inv["customer_name"] = resolve_customer_identity(inv["customer_name"])

    merged_custs: dict[str, dict] = {}
    for c in rep.get("customers", []):
        cname = resolve_customer_identity(c.get("customer_name"))
        c["customer_name"] = cname
        c["id"] = cname
        k = normalize_arabic_name(cname)
        existing = merged_custs.get(k)
        if existing is None:
            merged_custs[k] = c
        else:
            existing["sales_amount"] = round(float(existing.get("sales_amount") or 0) + float(c.get("sales_amount") or 0), 2)
            existing["collected_amount"] = round(float(existing.get("collected_amount") or 0) + float(c.get("collected_amount") or 0), 2)
            existing["prev_balance"] = round(float(existing.get("prev_balance") or 0) + float(c.get("prev_balance") or 0), 2)
            existing["outstanding_amount"] = round(float(existing.get("outstanding_amount") or 0) + float(c.get("outstanding_amount") or 0), 2)
            existing["invoice_count"] = int(existing.get("invoice_count") or 0) + int(c.get("invoice_count") or 0)
            existing["total_qty"] = round(float(existing.get("total_qty") or 0) + float(c.get("total_qty") or 0), 3)
            s_amt = float(existing["sales_amount"])
            existing["collection_ratio"] = float(existing["collected_amount"]) / s_amt if s_amt > 0 else 0.0
    rep["customers"] = list(merged_custs.values())

    merged_cp: dict[tuple[str, str], dict] = {}
    for cp in rep.get("customerProducts", []):
        cname = resolve_customer_identity(cp.get("customer_name"))
        pname = str(cp.get("product_name") or "").strip()
        cp["customer_name"] = cname
        key = (normalize_arabic_name(cname), pname)
        ex = merged_cp.get(key)
        if ex is None:
            merged_cp[key] = cp
        else:
            ex["quantity"] = round(float(ex.get("quantity") or 0) + float(cp.get("quantity") or 0), 3)
            ex["total_amount"] = round(float(ex.get("total_amount") or 0) + float(cp.get("total_amount") or 0), 2)
            ex["unit_price"] = round(ex["total_amount"] / ex["quantity"], 2) if ex["quantity"] > 0 else 0
    rep["customerProducts"] = list(merged_cp.values())


def build_products_from_cp(cp_list: list[dict]) -> list[dict]:
    agg: dict[str, dict] = {}
    for cp in cp_list:
        pname = str(cp.get("product_name") or "").strip()
        if not pname or is_excluded(pname):
            continue
        cur = agg.setdefault(
            pname,
            {
                "product_name": pname,
                "total_qty": 0.0,
                "sales_qty": 0.0,
                "mfg_qty": 0.0,
                "total_amount": 0.0,
                "category": infer_category(pname),
            },
        )
        qty = float(cp.get("quantity") or 0)
        amt = float(cp.get("total_amount") or 0)
        cur["sales_qty"] = round(cur["sales_qty"] + qty, 3)
        cur["total_qty"] = round(cur["total_qty"] + qty, 3)
        cur["total_amount"] = round(cur["total_amount"] + amt, 2)
    return list(agg.values())


def compute_qty_split(products: list[dict]) -> tuple[float, float, float]:
    raw_qty = 0.0
    feed_qty = 0.0
    total_qty = 0.0
    for p in products:
        q = float(p.get("sales_qty") or p.get("total_qty") or 0)
        total_qty += q
        cat = p.get("category") or infer_category(p.get("product_name", ""))
        if cat == "علف":
            feed_qty += q
        elif cat in ("خامات", "إضافات"):
            raw_qty += q
    return round(total_qty, 3), round(raw_qty, 3), round(feed_qty, 3)


def build_report_from_invoices(
    date_str: str,
    inv_map: dict[str, dict],
    collections_by_cust: dict[str, float],
    now_iso: str,
    existing_id: str | None = None,
    pdf_balances: dict[str, tuple[float, float, float]] | None = None,
) -> dict:
    sorted_invs = sorted(inv_map.values(), key=lambda x: int(x["invoice_no"][1:]))
    invoices = [
        {
            "invoice_no": iv["invoice_no"],
            "invoice_date": iv["invoice_date"],
            "customer_name": iv["customer_name"],
            "item_name": None,
            "quantity": None,
            "unit_price": None,
            "total_amount": round(iv["total_amount"], 2),
        }
        for iv in sorted_invs
    ]

    cust_sales: dict[str, float] = defaultdict(float)
    cust_inv_cnt: dict[str, int] = defaultdict(int)
    cust_qty: dict[str, float] = defaultdict(float)
    cp_agg: dict[tuple[str, str], dict] = {}
    name_by_norm: dict[str, str] = {}

    for iv in sorted_invs:
        cname = iv["customer_name"]
        norm = normalize_arabic_name(cname)
        canon = name_by_norm.setdefault(norm, cname)
        cust_sales[canon] += iv["total_amount"]
        cust_inv_cnt[canon] += 1
        for prod, qty, tot in iv["lines"]:
            cust_qty[canon] += qty
            key = (canon, prod)
            entry = cp_agg.setdefault(key, {"qty": 0.0, "total": 0.0})
            entry["qty"] += qty
            entry["total"] += tot

    # Map collections cleanly to canonical names
    coll_by_canon: dict[str, float] = defaultdict(float)
    total_qabd = 0.0
    for raw_c, amt in collections_by_cust.items():
        if "نور" in normalize_arabic_name(raw_c) and "نقد" in normalize_arabic_name(raw_c):
            continue
        total_qabd += amt
        norm = normalize_arabic_name(raw_c)
        canon = name_by_norm.setdefault(norm, raw_c)
        coll_by_canon[canon] += amt

    if pdf_balances:
        for raw_c, (coll_v, _prev_v, _out_v) in pdf_balances.items():
            norm = normalize_arabic_name(raw_c)
            canon = name_by_norm.setdefault(norm, raw_c)
            coll_by_canon[canon] = coll_v
        total_qabd = sum(coll_by_canon.values())

    all_names = list(dict.fromkeys(list(cust_sales.keys()) + list(coll_by_canon.keys())))
    customers = []
    for cname in all_names:
        sales_amt = round(cust_sales.get(cname, 0.0), 2)
        coll_amt = round(coll_by_canon.get(cname, 0.0), 2)
        if is_cash_name(cname) and coll_amt == 0 and sales_amt > 0:
            coll_amt = sales_amt
        prev_bal = 0.0
        out_amt = round(prev_bal + sales_amt - coll_amt, 2)
        if pdf_balances:
            for k, (cv, pv, ov) in pdf_balances.items():
                if normalize_arabic_name(k) == normalize_arabic_name(cname):
                    coll_amt = cv
                    prev_bal = pv
                    out_amt = ov
                    break
        ratio = (coll_amt / sales_amt) if sales_amt > 0 else 0.0
        customers.append(
            {
                "id": cname,
                "customer_name": cname,
                "sales_amount": sales_amt,
                "collected_amount": coll_amt,
                "prev_balance": prev_bal,
                "outstanding_amount": out_amt,
                "collection_ratio": ratio,
                "invoice_count": cust_inv_cnt.get(cname, 0),
                "total_qty": round(cust_qty.get(cname, 0.0), 3),
                "risk_score": 0,
                "status": "normal",
                "is_new": False,
            }
        )

    cp_list = [
        {
            "customer_name": cname,
            "product_name": pname,
            "quantity": round(d["qty"], 3),
            "total_amount": round(d["total"], 2),
            "unit_price": round(d["total"] / d["qty"], 2) if d["qty"] > 0 else 0,
        }
        for (cname, pname), d in cp_agg.items()
    ]
    products = build_products_from_cp(cp_list)
    total_qty, raw_qty, feed_qty = compute_qty_split(products)
    total_sales = round(sum(iv["total_amount"] for iv in sorted_invs), 2)
    total_collected = round(
        sum(c["collected_amount"] for c in customers if c["sales_amount"] > 0), 2
    )
    active_custs = [c for c in customers if c["sales_amount"] > 0 or c["invoice_count"] > 0]
    inv_cnt = len(invoices)
    if total_qabd < total_collected:
        total_qabd = total_collected

    return {
        "report": {
            "id": existing_id or str(uuid.uuid4()),
            "report_date": date_str,
            "total_sales": total_sales,
            "total_collected": total_collected,
            "total_receipts_qabd": round(total_qabd, 2),
            "total_collected_from_sheet": total_collected,
            "total_sales_from_sheet": total_sales,
            "collection_rate": (total_collected / total_sales) if total_sales > 0 else 0.0,
            "total_qty": total_qty,
            "raw_material_qty": raw_qty,
            "feed_qty": feed_qty,
            "customer_count": len(active_custs),
            "invoice_count": inv_cnt,
            "average_invoice": (total_sales / inv_cnt) if inv_cnt > 0 else 0.0,
            "total_receivables": round(total_sales - total_qabd, 2),
            "opening_balance": 0.0,
            "is_manual": True,
            "uploaded_by": None,
            "ai_summary": None,
            "updated_at": now_iso,
        },
        "customers": customers,
        "sabeqCustomers": [],
        "products": products,
        "customerProducts": cp_list,
        "invoices": invoices,
        "inventory": [],
    }


def repair_reports(apply: bool, full_2026: bool = False, preview_out: str | None = None) -> int:
    with open(PUBLIC_SALES, encoding="utf-8") as f:
        sales: list[dict] = json.load(f)

    by_date = {r["report"]["report_date"]: r for r in sales if r.get("report", {}).get("report_date")}
    min_dt = FULL_2026_START_DATE if full_2026 else MIN_START_DATE
    af_by_date = load_akher_fatora(min_dt)
    haraka_qty = load_haraka_qty_map(min_dt)
    jul_dates = {"2026-07-19", "2026-07-20", "2026-07-21", "2026-07-22", "2026-07-23"}
    edarat_colls, ed_inv_totals = load_edarat_sales_and_collections(
        None if full_2026 else jul_dates,
        min_dt,
        "2026-07-23",
    )

    # Reconcile net invoice header discounts (< 2026-07-19) from EDARA["المبيعات"] & cross-check HARAKA qty
    haraka_qty_diffs = 0
    ed_net_adjusted = 0
    for dt, dmap in af_by_date.items():
        for no, iv in dmap.items():
            if haraka_qty and no in haraka_qty:
                ak_q = round(sum(q for _, q, _ in iv["lines"]), 3)
                if abs(ak_q - haraka_qty[no]) > 0.05:
                    haraka_qty_diffs += 1
            if dt < MIN_START_DATE and no in ed_inv_totals and abs(iv["total_amount"] - ed_inv_totals[no]) > 1.0:
                iv["total_amount"] = round(ed_inv_totals[no], 2)
                ed_net_adjusted += 1

    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    changes: list[str] = []

    # 1. Replace fake 2026-07-19/20 and add 2026-07-21..23
    for dt in sorted(jul_dates):
        old = by_date.get(dt)
        old_id = old["report"].get("id") if old else None
        rebuilt = build_report_from_invoices(
            dt,
            af_by_date.get(dt, {}),
            edarat_colls.get(dt, {}),
            now_iso,
            existing_id=old_id,
        )
        by_date[dt] = rebuilt
        changes.append(
            f"REBUILD {dt}: sales={rebuilt['report']['total_sales']:,.0f}, invs={len(rebuilt['invoices'])}, coll={rebuilt['report']['total_collected']:,.0f}"
        )

    # 2. Rebuild missing 2026-10-10 using verified Oct 10 PDF collections
    oct10 = build_report_from_invoices(
        "2026-10-10",
        af_by_date.get("2026-10-10", {}),
        {},
        now_iso,
        pdf_balances=OCT_10_COLLECTIONS,
    )
    by_date["2026-10-10"] = oct10
    changes.append(
        f"REBUILD 2026-10-10: sales={oct10['report']['total_sales']:,.0f}, invs={len(oct10['invoices'])}, coll={oct10['report']['total_collected']:,.0f}"
    )

    # 3. Clean polluted 2026-10-17: retain true 17 invoices & genuine collections only
    r17 = by_date["2026-10-17"]
    inv17 = af_by_date.get("2026-10-17", {})
    orig_cust17 = {normalize_arabic_name(c["customer_name"]): c for c in r17.get("customers", [])}
    colls17: dict[str, float] = {}
    for c in r17.get("customers", []):
        cname = c["customer_name"]
        norm = normalize_arabic_name(cname)
        inv_norms = {normalize_arabic_name(iv["customer_name"]) for iv in inv17.values()}
        coll_amt = float(c.get("collected_amount") or 0)
        if coll_amt > 0 and (norm in inv_norms or float(c.get("sales_amount") or 0) == 0):
            colls17[cname] = coll_amt
    clean17 = build_report_from_invoices(
        "2026-10-17",
        inv17,
        colls17,
        now_iso,
        existing_id=r17["report"].get("id"),
    )
    # Preserve authentic opening/closing & collection-only metadata from original 10-17
    clean17["report"]["opening_balance"] = r17["report"].get("opening_balance", 0)
    clean17["report"]["total_receipts_qabd"] = r17["report"].get("total_receipts_qabd", clean17["report"]["total_receipts_qabd"])
    clean17["report"]["total_receivables"] = r17["report"].get("total_receivables", 0)
    for c in clean17["customers"]:
        oc = orig_cust17.get(normalize_arabic_name(c["customer_name"]))
        if oc and float(oc.get("sales_amount") or 0) == float(c["sales_amount"]):
            c["prev_balance"] = oc.get("prev_balance", c["prev_balance"])
            c["outstanding_amount"] = oc.get("outstanding_amount", c["outstanding_amount"])
    by_date["2026-10-17"] = clean17
    changes.append(
        f"CLEAN 2026-10-17: custs {len(r17['customers'])} -> {len(clean17['customers'])}, sales={clean17['report']['total_sales']:,.0f}"
    )

    # 4. Clean polluted 2026-11-07: restore M4250-M4272 & drop 2026-11-08 leaked rows
    r07 = by_date["2026-11-07"]
    inv07 = af_by_date.get("2026-11-07", {})
    clean07 = build_report_from_invoices(
        "2026-11-07",
        inv07,
        NOV_07_COLLECTIONS,
        now_iso,
        existing_id=r07["report"].get("id"),
    )
    clean07["report"]["opening_balance"] = r07["report"].get("opening_balance", 0)
    clean07["report"]["total_receivables"] = round(
        clean07["report"]["opening_balance"]
        + clean07["report"]["total_sales"]
        - clean07["report"]["total_receipts_qabd"],
        2,
    )
    by_date["2026-11-07"] = clean07
    changes.append(
        f"CLEAN 2026-11-07: sales {r07['report']['total_sales']:,.0f} -> {clean07['report']['total_sales']:,.0f}, invs {len(r07['invoices'])} -> {len(clean07['invoices'])}, custs {len(r07['customers'])} -> {len(clean07['customers'])}"
    )

    # 5. Backfill remaining missing post-2026-07-19 days (e.g. 2026-09-14: M3576-M3580) & existing-day missing invoices
    if "2026-09-14" not in by_date and af_by_date.get("2026-09-14"):
        sep14 = build_report_from_invoices(
            "2026-09-14",
            af_by_date["2026-09-14"],
            {},
            now_iso,
            pdf_balances=SEPT_14_COLLECTIONS,
        )
        by_date["2026-09-14"] = sep14
        changes.append(
            f"REBUILD 2026-09-14: sales={sep14['report']['total_sales']:,.0f}, invs={len(sep14['invoices'])}, coll={sep14['report']['total_collected']:,.0f}"
        )

    skip_dates = jul_dates | {"2026-09-14", "2026-10-10", "2026-10-17", "2026-11-07"}
    existing_invs = {
        str(i.get("invoice_no") or "").strip()
        for dt, rep in by_date.items()
        for i in rep.get("invoices", [])
        if i.get("invoice_no")
    }
    patched_count = 0
    for dt in sorted(af_by_date):
        if dt < MIN_START_DATE or dt in skip_dates or dt not in by_date:
            continue
        rep = by_date[dt]
        missing_for_dt = [
            iv for inv_no, iv in sorted(af_by_date[dt].items(), key=lambda x: int(x[0][1:]))
            if inv_no not in existing_invs
        ]
        if not missing_for_dt:
            continue

        cust_by_norm = {normalize_arabic_name(c.get("customer_name", "")): c for c in rep.get("customers", [])}
        cp_by_key = {
            (normalize_arabic_name(cp.get("customer_name", "")), str(cp.get("product_name", "")).strip()): cp
            for cp in rep.get("customerProducts", [])
        }
        added_sales = 0.0
        added_cash_coll = 0.0
        for iv in missing_for_dt:
            existing_invs.add(iv["invoice_no"])
            patched_count += 1
            amt = round(iv["total_amount"], 2)
            added_sales += amt
            rep.setdefault("invoices", []).append(
                {
                    "invoice_no": iv["invoice_no"],
                    "invoice_date": iv["invoice_date"],
                    "customer_name": iv["customer_name"],
                    "item_name": None,
                    "quantity": None,
                    "unit_price": None,
                    "total_amount": amt,
                }
            )
            norm = normalize_arabic_name(iv["customer_name"])
            c_entry = cust_by_norm.get(norm)
            inv_qty = round(sum(q for _, q, _ in iv["lines"]), 3)
            if c_entry is None:
                cash = is_cash_name(iv["customer_name"])
                c_entry = {
                    "id": iv["customer_name"],
                    "customer_name": iv["customer_name"],
                    "sales_amount": amt,
                    "collected_amount": amt if cash else 0.0,
                    "prev_balance": 0.0,
                    "outstanding_amount": 0.0 if cash else amt,
                    "collection_ratio": 1.0 if cash else 0.0,
                    "invoice_count": 1,
                    "total_qty": inv_qty,
                    "risk_score": 0,
                    "status": "normal",
                    "is_new": False,
                }
                rep.setdefault("customers", []).append(c_entry)
                cust_by_norm[norm] = c_entry
                if cash:
                    added_cash_coll += amt
            else:
                c_entry["sales_amount"] = round(float(c_entry.get("sales_amount") or 0) + amt, 2)
                c_entry["invoice_count"] = int(c_entry.get("invoice_count") or 0) + 1
                c_entry["total_qty"] = round(float(c_entry.get("total_qty") or 0) + inv_qty, 3)
                if is_cash_name(iv["customer_name"]):
                    c_entry["collected_amount"] = round(float(c_entry.get("collected_amount") or 0) + amt, 2)
                    added_cash_coll += amt
                else:
                    c_entry["outstanding_amount"] = round(float(c_entry.get("outstanding_amount") or 0) + amt, 2)
                c_entry["collection_ratio"] = (
                    float(c_entry["collected_amount"]) / float(c_entry["sales_amount"])
                    if float(c_entry["sales_amount"]) > 0
                    else 0.0
                )

            for prod, qty, tot in iv["lines"]:
                key = (norm, prod)
                cp = cp_by_key.get(key)
                if cp is None:
                    cp = {
                        "customer_name": c_entry["customer_name"],
                        "product_name": prod,
                        "quantity": round(qty, 3),
                        "total_amount": round(tot, 2),
                        "unit_price": round(tot / qty, 2) if qty > 0 else 0,
                    }
                    rep.setdefault("customerProducts", []).append(cp)
                    cp_by_key[key] = cp
                else:
                    cp["quantity"] = round(float(cp.get("quantity") or 0) + qty, 3)
                    cp["total_amount"] = round(float(cp.get("total_amount") or 0) + tot, 2)
                    cp["unit_price"] = round(cp["total_amount"] / cp["quantity"], 2) if cp["quantity"] > 0 else 0

        rep["products"] = build_products_from_cp(rep.get("customerProducts", []))
        total_qty, raw_qty, feed_qty = compute_qty_split(rep["products"])
        r_meta = rep["report"]
        r_meta["total_sales"] = round(float(r_meta.get("total_sales") or 0) + added_sales, 2)
        r_meta["total_sales_from_sheet"] = r_meta["total_sales"]
        if added_cash_coll > 0:
            r_meta["total_collected"] = round(float(r_meta.get("total_collected") or 0) + added_cash_coll, 2)
            r_meta["total_collected_from_sheet"] = r_meta["total_collected"]
            r_meta["total_receipts_qabd"] = round(float(r_meta.get("total_receipts_qabd") or 0) + added_cash_coll, 2)
        r_meta["collection_rate"] = (
            r_meta["total_collected"] / r_meta["total_sales"] if r_meta["total_sales"] > 0 else 0.0
        )
        r_meta["invoice_count"] = len(rep["invoices"])
        r_meta["customer_count"] = sum(
            1 for c in rep["customers"] if float(c.get("sales_amount") or 0) > 0 or int(c.get("invoice_count") or 0) > 0
        )
        r_meta["average_invoice"] = (
            r_meta["total_sales"] / r_meta["invoice_count"] if r_meta["invoice_count"] > 0 else 0.0
        )
        r_meta["total_qty"] = total_qty
        r_meta["raw_material_qty"] = raw_qty
        r_meta["feed_qty"] = feed_qty
        r_meta["updated_at"] = now_iso
        changes.append(
            f"PATCH {dt}: +{len(missing_for_dt)} invs ({', '.join(x['invoice_no'] for x in missing_for_dt)}), +sales={added_sales:,.0f}"
        )

    # 6. Optional full-2026 backfill (2026-01-01 .. 2026-07-18) from AKHER/HARAKA + EDARA["التحصيلات"] + 2025 closing balances
    pre_added_days = 0
    pre_added_invs = 0
    if full_2026:
        running_bal = load_2025_closing_balances()
        pre_dates = sorted({d for d in af_by_date if FULL_2026_START_DATE <= d < MIN_START_DATE} | {d for d in edarat_colls if FULL_2026_START_DATE <= d < MIN_START_DATE})
        for dt in pre_dates:
            if dt in by_date:
                continue
            clean_map = {}
            for no, iv in af_by_date.get(dt, {}).items():
                if no not in existing_invs:
                    existing_invs.add(no)
                    clean_map[no] = iv
            rep = build_report_from_invoices(dt, clean_map, edarat_colls.get(dt, {}), now_iso)
            for c in rep["customers"]:
                k = normalize_arabic_name(c["customer_name"])
                pb = round(running_bal.get(k, 0.0), 2)
                out = round(pb + float(c["sales_amount"]) - float(c["collected_amount"]), 2)
                c["prev_balance"] = pb
                c["outstanding_amount"] = out
                running_bal[k] = out
            by_date[dt] = rep
            pre_added_days += 1
            pre_added_invs += len(clean_map)
        changes.append(
            f"FULL-2026 BACKFILL (2026-01-01..2026-07-18): +{pre_added_days} days, +{pre_added_invs} invs, ed_net_adjusted={ed_net_adjusted}"
        )

    # Canonicalize central customer aliases cleanly across all reports & verify M4075 jump
    for rep in by_date.values():
        canonicalize_report_aliases(rep)

    # Final validation across all reports
    repaired_list = [by_date[d] for d in sorted(by_date.keys(), reverse=True)]
    seen_invs: dict[str, str] = {}
    dup_invs = []
    mismatches = []
    for rep in repaired_list:
        d = rep["report"]["report_date"]
        for inv in rep.get("invoices", []):
            no = str(inv.get("invoice_no") or "").strip()
            if not no:
                continue
            if no in seen_invs:
                dup_invs.append((no, seen_invs[no], d))
            else:
                seen_invs[no] = d
        ts = float(rep["report"].get("total_sales") or 0)
        cs = sum(float(c.get("sales_amount") or 0) for c in rep.get("customers", []))
        invs_s = sum(float(i.get("total_amount") or 0) for i in rep.get("invoices", []))
        if abs(ts - cs) > 2 or abs(ts - invs_s) > 2:
            mismatches.append((d, ts, cs, invs_s))

    print(f"Reports: {len(sales)} -> {len(repaired_list)}")
    print(f"HARAKA vs AKHER qty mismatches (>0.05 kg): {haraka_qty_diffs}")
    print(f"Missing invoices patched on existing days: {patched_count}")
    for c in changes:
        print(" ", c)
    print(f"Duplicate invoices after repair: {len(dup_invs)} {dup_invs[:5]}")
    print(f"Sales total mismatches (>2 EGP): {len(mismatches)} {mismatches[:5]}")

    if dup_invs or mismatches or haraka_qty_diffs:
        print("ABORTING: validation failed!", file=sys.stderr)
        return 1

    if preview_out:
        os.makedirs(os.path.dirname(os.path.abspath(preview_out)), exist_ok=True)
        with open(preview_out, "w", encoding="utf-8") as f:
            json.dump(repaired_list, f, ensure_ascii=False)
        print(f"WROTE preview JSON ({len(repaired_list)} reports) -> {preview_out}")

    if apply:
        payload = json.dumps(repaired_list, ensure_ascii=False)
        with open(PUBLIC_SALES, "w", encoding="utf-8") as f:
            f.write(payload)
        if os.path.isdir(os.path.dirname(DIST_SALES)):
            with open(DIST_SALES, "w", encoding="utf-8") as f:
                f.write(payload)
        print(f"WROTE repaired sales_data.json ({len(repaired_list)} reports) to public/ and dist/")
    else:
        print("DRY-RUN ONLY (pass --apply to write production files)")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--full-2026", action="store_true")
    parser.add_argument("--preview-out", type=str, default=None)
    args = parser.parse_args()
    sys.exit(
        repair_reports(
            apply=args.apply and not args.dry_run,
            full_2026=args.full_2026,
            preview_out=args.preview_out,
        )
    )


if __name__ == "__main__":
    main()
