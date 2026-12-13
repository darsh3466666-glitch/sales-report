#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Unit & acceptance tests for scripts/treasury_history.py.

Tests sequential versioned batch resolution, sheet renewals, corrections,
deletions, same-amount / same-customer repeats, carry-over filtering, live-feed
freshness ordering, and fallback-only cache semantics without mutating live data.
"""

import json
import os
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import treasury_history as th


def _tx(desc, amount, tx_type="كاش", date="2026-12-13", receipt=None):
    item = {
        "description": desc,
        "amount": float(amount),
        "type": tx_type,
        "date": date,
    }
    if receipt is not None:
        item["receipt"] = receipt
    return item


def _snap(report_date, items, last_updated=None):
    out = {
        "reportDate": report_date,
        "transactions": {"incoming": items},
    }
    if last_updated:
        out["lastUpdated"] = last_updated
    return out


def test_amount_correction():
    s1 = [
        _tx("عميل أول", 600, date="2026-12-13"),
        _tx("عميل ثاني", 100000, date="2026-12-13"),
        _tx("عميل ثالث", 29500, date="2026-12-13"),
        _tx("عميل رابع", 70000, date="2026-12-13"),
    ]
    s2 = [
        _tx("عميل أول", 600, date="2026-12-13"),
        _tx("عميل ثاني", 100000, date="2026-12-13"),
        _tx("عميل ثالث", 29480, date="2026-12-13"),
        _tx("عميل رابع", 70000, date="2026-12-13"),
    ]
    merged = th._merge_tx_sources([s1, s2])
    amounts = [t["amount"] for t in merged]
    assert amounts == [600.0, 100000.0, 29480.0, 70000.0], f"Unexpected amounts: {amounts}"
    assert sum(amounts) == 200080.0

    # Also works on a 1-row sheet
    single = th._merge_tx_sources([[_tx("عميل منفرد", 29500)], [_tx("عميل منفرد", 29480)]])
    assert len(single) == 1 and single[0]["amount"] == 29480.0
    print("PASS: test_amount_correction (multi-row & 1-row)")


def test_name_and_type_correction():
    # Including 2-of-4 rows edited for the same customer (as observed 2026-12-09)
    s1 = [
        _tx("نقدي", 15000, "كاش", "2026-12-09"),
        _tx("عميل ثابت", 300000, "كاش", "2026-12-09"),
        _tx("عميل أ", 23000, "اتصالات كاش", "2026-12-09"),
        _tx("عميل أ", 27000, "ب مصر", "2026-12-09"),
    ]
    s2 = [
        _tx("نقدي", 15000, "كاش", "2026-12-09"),
        _tx("عميل ثابت", 300000, "ب مصر", "2026-12-09"),
        _tx("الحاج عميل أ - فرع", 23000, "اتصالات كاش", "2026-12-09"),
        _tx("الحاج عميل أ - فرع", 27000, "ب مصر", "2026-12-09"),
    ]
    merged = th._merge_tx_sources([s1, s2])
    assert len(merged) == 4, f"Expected 4 rows, got {len(merged)}"
    assert sum(t["amount"] for t in merged) == 365000.0
    assert merged[1]["type"] == "ب مصر"
    assert merged[2]["description"] == "الحاج عميل أ - فرع"
    print("PASS: test_name_and_type_correction")


def test_row_deletion():
    s1 = [
        _tx("عميل 1", 10000),
        _tx("عميل محذوف", 134911),
        _tx("عميل 2", 15000),
        _tx("عميل 3", 6000),
    ]
    s2 = [
        _tx("عميل 1", 10000),
        _tx("عميل 2", 15000),
        _tx("عميل 3", 6000),
    ]
    merged = th._merge_tx_sources([s1, s2])
    assert len(merged) == 3 and sum(t["amount"] for t in merged) == 31000.0

    # Also test deleting 1 of 2 named rows (2 -> 1)
    small = th._merge_tx_sources([[_tx("عميل أ", 5000), _tx("عميل محذوف", 9000)], [_tx("عميل أ", 5000)]])
    assert len(small) == 1 and small[0]["description"] == "عميل أ"
    print("PASS: test_row_deletion")


def test_duplicate_amounts_and_same_person_two_payments():
    # Two genuine payments with same amount + two payments for same person with different amounts
    s1 = [
        _tx("عميل مكرر", 25000, "أ احمد", "2026-12-10"),
        _tx("عميل مكرر", 25000, "الحاج منير ف", "2026-12-10"),
        _tx("عميل مكرر", 10000, "اتصالات كاش", "2026-12-10"),
    ]
    s2 = list(s1) + [_tx("عميل جديد", 8000, "كاش", "2026-12-10")]
    merged = th._merge_tx_sources([s1, s2])
    assert len(merged) == 4, f"Expected 4 rows, got {len(merged)}"
    assert sum(t["amount"] for t in merged) == 68000.0
    print("PASS: test_duplicate_amounts_and_same_person_two_payments")


def test_sheet_renewal_preserves_earlier_batch():
    # Morning batch evolves with an amount fix, then sheet is cleared & renewed
    b1_v1 = [
        _tx("نقدي", 850, date="2026-12-03"),
        _tx("عميل صباحي 1", 200000, date="2026-12-03"),
        _tx("عميل صباحي 2", 75000, date="2026-12-03"),
        _tx("عميل صباحي 3", 19500, date="2026-12-03"),
    ]
    b1_v2 = [
        _tx("نقدي", 850, date="2026-12-03"),
        _tx("عميل صباحي 1", 200000, date="2026-12-03"),
        _tx("عميل صباحي 2", 75000, date="2026-12-03"),
        _tx("عميل صباحي 3", 19000, date="2026-12-03"),  # amount edited before renewal
    ]
    # Sheet renewed (even with one coincidental generic نقدي 850 overlap)
    b2_v1 = [
        _tx("نقدي", 850, date="2026-12-03"),
        _tx("عميل مسائي 1", 250000, date="2026-12-03"),
        _tx("عميل مسائي 2", 50000, date="2026-12-03"),
        _tx("عميل مسائي 3", 54300, date="2026-12-03"),
    ]
    b2_v2 = [
        _tx("نقدي", 850, date="2026-12-03"),
        _tx("عميل مسائي 1", 250000, date="2026-12-03"),
        _tx("عميل مسائي 2", 50000, date="2026-12-03"),
        _tx("عميل مسائي 3", 54300, date="2026-12-03"),
        _tx("عميل مسائي 4", 45000, date="2026-12-03"),
    ]
    merged = th._merge_tx_sources([b1_v1, b1_v2, [], b2_v1, b2_v2])
    assert len(merged) == 9, f"Expected 4 + 5 = 9 rows, got {len(merged)}"
    assert sum(t["amount"] for t in merged) == (850 + 200000 + 75000 + 19000) + (850 + 250000 + 50000 + 54300 + 45000)
    print("PASS: test_sheet_renewal_preserves_earlier_batch")


def test_polluted_cache_and_live_feed_and_carryover():
    ws, we = "2026-12-09", "2026-12-15"
    # Day 1 (12-12) fetched normally; Day 2 (12-13) has correction 29500 -> 29480 AND stale CDN live feed
    # AND Day 0 (12-10) failed to fetch from history so it falls back to cache
    # AND Day 2 snapshot 0 accidentally carried over Day 1 + added 1 new row (carry-over check)
    snaps_by_date = {
        "2026-12-12": [
            ("2026-12-12T17:41:57+02:00", _snap("2026-12-12", [
                {"description": "عميل السبت 1", "amount": 10000, "type": "كاش"},
                {"description": "عميل السبت 2", "amount": 20000, "type": "ب مصر"},
                {"description": "عميل السبت 3", "amount": 30000, "type": "كاش"},
            ], "2026-12-12 17:41:57")),
        ],
        "2026-12-13": [
            ("2026-12-13T11:49:43+02:00", _snap("2026-12-13", [
                {"description": "عميل السبت 1", "amount": 10000, "type": "كاش"},
                {"description": "عميل السبت 2", "amount": 20000, "type": "ب مصر"},
                {"description": "عميل السبت 3", "amount": 30000, "type": "كاش"},
                {"description": "عميل الأحد أ", "amount": 29500, "type": "كاش"},
                {"description": "عميل الأحد ب", "amount": 70000, "type": "كاش"},
                {"description": "عميل الأحد ج", "amount": 50000, "type": "ب مصر"},
            ], "2026-12-13 11:49:43")),
            ("2026-12-13T11:54:27+02:00", _snap("2026-12-13", [
                {"description": "عميل السبت 1", "amount": 10000, "type": "كاش"},
                {"description": "عميل السبت 2", "amount": 20000, "type": "ب مصر"},
                {"description": "عميل السبت 3", "amount": 30000, "type": "كاش"},
                {"description": "عميل الأحد أ", "amount": 29480, "type": "كاش"},
                {"description": "عميل الأحد ب", "amount": 70000, "type": "كاش"},
                {"description": "عميل الأحد ج", "amount": 50000, "type": "ب مصر"},
            ], "2026-12-13 11:54:27")),
        ],
    }
    # Stale live feed (older lastUpdated than 11:54:27) still carries 29500!
    stale_live = _snap("2026-12-13", [
        {"description": "عميل الأحد أ", "amount": 29500, "type": "كاش"},
        {"description": "عميل الأحد ب", "amount": 70000, "type": "كاش"},
        {"description": "عميل الأحد ج", "amount": 50000, "type": "ب مصر"},
    ], "2026-12-13 11:49:43")

    with tempfile.TemporaryDirectory() as tmp_dir:
        cache_file = os.path.join(tmp_dir, "cashflow_data.json")
        with open(cache_file, "w", encoding="utf-8") as f:
            json.dump({
                "weeklyTreasuryTransactions": [
                    _tx("عميل الخميس", 40000, "كاش", "2026-12-10", "live_2026-12-10_0"),
                    _tx("عميل السبت 1", 10000, "كاش", "2026-12-12", "live_2026-12-12_0"),
                    # Polluted pre-correction + corrected rows in old cache!
                    _tx("عميل الأحد أ", 29500, "كاش", "2026-12-13", "live_2026-12-13_0"),
                    _tx("عميل الأحد أ", 29480, "كاش", "2026-12-13", "live_2026-12-13_1"),
                    _tx("عميل الأحد ب", 70000, "كاش", "2026-12-13", "live_2026-12-13_2"),
                    _tx("عميل الأحد ج", 50000, "ب مصر", "2026-12-13", "live_2026-12-13_3"),
                ]
            }, f, ensure_ascii=False)

        with patch.object(th, "_fetch_snapshots_via_git", return_value=(snaps_by_date, True)), \
             patch.object(th, "_fetch_live_today_snapshot", return_value=("2026-12-13", stale_live, True)):
            txs, meta = th.assemble_weekly_treasury_transactions(ws, we, cache_paths=[cache_file])

    by_dt = {}
    for t in txs:
        by_dt.setdefault(t["date"], []).append(t)

    assert meta["preservedCacheDates"] == ["2026-12-10"], f"Unexpected cache dates: {meta['preservedCacheDates']}"
    assert sum(t["amount"] for t in by_dt["2026-12-10"]) == 40000.0
    assert len(by_dt["2026-12-12"]) == 3 and sum(t["amount"] for t in by_dt["2026-12-12"]) == 60000.0
    assert len(by_dt["2026-12-13"]) == 3, f"Expected 3 rows on 12-13, got {by_dt['2026-12-13']}"
    assert sum(t["amount"] for t in by_dt["2026-12-13"]) == 149480.0
    assert all(t["amount"] != 29500.0 for t in by_dt["2026-12-13"])

    # Also test offline live-only with polluted cache (historyOk=False, liveOk=True)
    with tempfile.TemporaryDirectory() as tmp_dir:
        cache_file = os.path.join(tmp_dir, "cashflow_data.json")
        with open(cache_file, "w", encoding="utf-8") as f:
            json.dump({
                "weeklyTreasuryTransactions": [
                    _tx("عميل الأحد أ", 29500, "كاش", "2026-12-13", "live_2026-12-13_0"),
                    _tx("عميل الأحد أ", 29480, "كاش", "2026-12-13", "live_2026-12-13_1"),
                    _tx("عميل الأحد ب", 70000, "كاش", "2026-12-13", "live_2026-12-13_2"),
                    _tx("عميل الأحد ج", 50000, "ب مصر", "2026-12-13", "live_2026-12-13_3"),
                ]
            }, f, ensure_ascii=False)
        fresh_live = _snap("2026-12-13", [
            {"description": "عميل الأحد أ", "amount": 29480, "type": "كاش"},
            {"description": "عميل الأحد ب", "amount": 70000, "type": "كاش"},
            {"description": "عميل الأحد ج", "amount": 50000, "type": "ب مصر"},
        ], "2026-12-13 11:54:27")
        with patch.object(th, "_fetch_snapshots_via_git", return_value=({}, False)), \
             patch.object(th, "_fetch_snapshots_via_github_api", return_value=({}, False)), \
             patch.object(th, "_fetch_live_today_snapshot", return_value=("2026-12-13", fresh_live, True)):
            txs_off, _ = th.assemble_weekly_treasury_transactions(ws, we, cache_paths=[cache_file])
        assert len(txs_off) == 3 and sum(t["amount"] for t in txs_off) == 149480.0

    print("PASS: test_polluted_cache_and_live_feed_and_carryover")


def test_real_week_2026_12_09():
    ws, we = "2026-12-09", "2026-12-15"
    # Verify real 2026-12-09..13 against latest snapshots of each day
    snaps, git_ok = th._fetch_snapshots_via_git(ws, we)
    assert git_ok and "2026-12-13" in snaps, "Git fetch of real treasury snapshots failed"

    # 1) Replay exact 15:23 cutoff (<= 2026-12-13T15:24:00)
    snaps_1523 = {
        dt: [
            item for item in items
            if dt != "2026-12-13" or item[0] <= "2026-12-13T15:24:00"
        ]
        for dt, items in snaps.items()
    }
    with patch.object(th, "_fetch_snapshots_via_git", return_value=(snaps_1523, True)), \
         patch.object(th, "_fetch_live_today_snapshot", return_value=(None, None, False)):
        txs_1523, _ = th.assemble_weekly_treasury_transactions(
            ws, we, cache_paths=["public/cashflow_data.json", "dist/cashflow_data.json"]
        )
    by_dt_1523 = {}
    for t in txs_1523:
        by_dt_1523.setdefault(t["date"], []).append(t)
    assert len(by_dt_1523["2026-12-13"]) == 14
    assert sum(t["amount"] for t in by_dt_1523["2026-12-13"]) == 1157805.0
    assert sum(t["amount"] for t in txs_1523) == 3106600.0
    m_rows_1523 = [t for t in by_dt_1523["2026-12-13"] if "محمود شعبان" in t["description"]]
    assert len(m_rows_1523) == 1 and m_rows_1523[0]["amount"] == 29480.0

    # 2) Run live right now and verify every day equals latest snapshot
    live_txs, meta = th.assemble_weekly_treasury_transactions(
        ws, we, cache_paths=["public/cashflow_data.json", "dist/cashflow_data.json"]
    )
    assert meta["historyOk"] and not meta["preservedCacheDates"]
    by_dt = {}
    for t in live_txs:
        by_dt.setdefault(t["date"], []).append(t)

    live_dt, live_d, live_ok = th._fetch_live_today_snapshot(ws, we)
    expected_week_sum = 0.0
    print("\n--- REAL WEEK (2026-12-09..2026-12-15) LIVE VERIFICATION ---")
    for dt in sorted(snaps):
        latest_snap = snaps[dt][-1][1]
        if live_ok and live_dt == dt and live_d is not None:
            if th._snapshot_updated_key(live_d) > th._snapshot_updated_key(latest_snap, snaps[dt][-1][0]):
                latest_snap = live_d
        latest_parsed = th._parse_snapshot_transactions(latest_snap, dt, ws, we)
        latest_sum = sum(t["amount"] for _, t in latest_parsed)
        assembled_sum = sum(t["amount"] for t in by_dt.get(dt, []))
        expected_week_sum += latest_sum
        print(f"  {dt}: assembled={len(by_dt.get(dt, []))} tx ({assembled_sum:,.2f}) | latest_snap={len(latest_parsed)} tx ({latest_sum:,.2f})")
        assert len(by_dt.get(dt, [])) == len(latest_parsed)
        assert abs(assembled_sum - latest_sum) < 0.01

    total_assembled = sum(t["amount"] for t in live_txs)
    print(f"  15:23 check: 2026-12-13={sum(t['amount'] for t in by_dt_1523['2026-12-13']):,.2f} (14 tx), week={sum(t['amount'] for t in txs_1523):,.2f}")
    print(f"  Runtime check: total={len(live_txs)} tx, week_sum={total_assembled:,.2f} (expected={expected_week_sum:,.2f})")
    m_rows = [t for t in by_dt["2026-12-13"] if "محمود شعبان" in t["description"]]
    assert len(m_rows) == 1 and m_rows[0]["amount"] == 29480.0
    assert abs(total_assembled - expected_week_sum) < 0.01
    print("PASS: test_real_week_2026_12_09")


if __name__ == "__main__":
    test_amount_correction()
    test_name_and_type_correction()
    test_row_deletion()
    test_duplicate_amounts_and_same_person_two_payments()
    test_sheet_renewal_preserves_earlier_batch()
    test_polluted_cache_and_live_feed_and_carryover()
    if "--live" in sys.argv:
        test_real_week_2026_12_09()
    print("\nALL TREASURY HISTORY TESTS PASSED")
