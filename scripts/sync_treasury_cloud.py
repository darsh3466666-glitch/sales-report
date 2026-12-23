import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury_history import (
    assemble_weekly_treasury_transactions,
    get_active_cashflow_week_window,
)


CAIRO_TZ = datetime.timezone(datetime.timedelta(hours=2))


def get_current_week_window(ref_date=None):
    if not ref_date:
        ref_date = datetime.datetime.now(CAIRO_TZ).date()
    offset = (ref_date.weekday() - 2) % 7
    start_date = ref_date - datetime.timedelta(days=offset)
    end_date = start_date + datetime.timedelta(days=6)
    return start_date.strftime("%Y-%m-%d"), end_date.strftime("%Y-%m-%d")


def sync_treasury():
    paths = ["public/cashflow_data.json", "dist/cashflow_data.json"]
    week_start, week_end = get_active_cashflow_week_window(
        cache_paths=paths,
        fallback_fn=get_current_week_window,
    )
    print(f"Syncing Treasury for Active Week: {week_start} to {week_end}")
    merged_txs, meta = assemble_weekly_treasury_transactions(
        week_start,
        week_end,
        cache_paths=paths,
        default_type="كاش",
        defer_after_week_end=True,
    )
    if meta.get("deferredAfterWeekEnd"):
        print("Treasury sync deferred until previous week is ended; keeping cashflow_data.json untouched.")
        return

    print(f"Assembled {len(merged_txs)} authentic weekly treasury transactions, total sum = {sum(t['amount'] for t in merged_txs)}")

    if not meta["historyOk"] and not meta["liveOk"]:
        print("Both Git/API snapshot and live treasury fetches failed; preserving existing cashflow_data.json untouched.")
        return

    if len(merged_txs) == 0:
        print("Fetched 0 weekly treasury transactions; preserving existing cashflow_data.json untouched.")
        return

    for p in paths:
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    cf_data = json.load(f)

                existing_txs = cf_data.get("weeklyTreasuryTransactions") or []
                if existing_txs == merged_txs:
                    print(f"No changes for {p}; skipping write.")
                    continue

                cf_data["weeklyTreasuryTransactions"] = merged_txs
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(cf_data, f, ensure_ascii=False, indent=2)
                print(f"Updated {p} successfully ({len(merged_txs)} transactions).")
            except Exception as e:
                print(f"Error updating {p}:", e)


if __name__ == "__main__":
    sync_treasury()
