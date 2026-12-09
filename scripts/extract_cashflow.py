import openpyxl
import json
import datetime
import os
import shutil
import sys
import tempfile
import time

EXCEL_FILE = r'D:\Mostafa Ibrahim\شيت تحصيل.xlsm'
PUBLIC_DIR = r'public'
DIST_DIR = r'dist'

import re
from functools import lru_cache

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury_history import (
    TREASURY_CUSTOMER_ALIASES,
    assemble_weekly_treasury_transactions,
    get_active_cashflow_week_window,
    normalize_arabic,
)

@lru_cache(maxsize=4096)
def clean_arabic_matching(text):
    if not text:
        return ''
    s = str(text).strip()
    s = re.sub(r'[\u064B-\u065F\u0670]', '', s)
    s = s.replace('أ', 'ا').replace('إ', 'ا').replace('آ', 'ا')
    s = s.replace('ة', 'ه').replace('ى', 'ي')
    s = s.replace('ذ', 'ز').replace('ظ', 'ض')
    s = ' '.join(s.split())
    s = re.sub(r'^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د|العمده|عمده)[\.\/\\\s\-_]+', '', s)
    s = re.sub(r'^[\.\/\\\-_]+', '', s)
    idx = s.find('(')
    if idx >= 0:
        s = s[:idx]
    idx_dash = s.find('-')
    if idx_dash >= 0:
        s = s[:idx_dash]
    s = re.sub(r'[\s\-_]+', ' ', s)
    s = s.replace('عيد التواب', 'عبدالتواب').replace('عبد ', 'عبد').replace('ابو ', 'ابو').replace('بن ', 'بن')
    for ch in ['/', '\\', '_', '.', ',', '،']:
        s = s.replace(ch, ' ')
    return ' '.join(s.split())

GENERIC_SINGLE_NAMES = {
    'احمد', 'محمد', 'محمود', 'علي', 'حسن', 'حسين', 'سيد', 'ابراهيم', 'مصطفي', 'مصطفى',
    'خالد', 'طارق', 'عمرو', 'عمر', 'يوسف', 'سعيد', 'اشرف', 'جمال', 'عادل', 'رضا', 'نقدي', 'كاش',
    'رمضان', 'شعبان', 'ربيع', 'صلاح', 'عدلي', 'مراد', 'جمعه', 'سعد', 'منصور', 'سلامه',
    'عطيه', 'فايز', 'فتحي', 'سامي', 'هاني', 'حسام', 'ايمن', 'توفيق', 'سمير', 'عمران',
    'صالح', 'عبدالله', 'محسن', 'كمال', 'وحيد', 'خميس', 'عثمان', 'رجب', 'مرسي', 'فؤاد',
    'ناصر', 'سالم', 'سليم', 'مدحت', 'شريف', 'هشام', 'وليد', 'ياسر', 'مجدي', 'نبيل', 'عصام'
}

GENERIC_ENTITIES = {
    'مزرعه', 'مزرعة', 'محل', 'شركه', 'شركة', 'مصنع', 'محطه', 'محطة',
    'توكيل', 'معرض', 'عميل', 'حساب', 'مكتب'
}

def is_one_edit_apart(s1, s2):
    s1 = s1.replace('ط', 'ت').replace('ص', 'س').replace('ظ', 'ز').rstrip('ي')
    s2 = s2.replace('ط', 'ت').replace('ص', 'س').replace('ظ', 'ز').rstrip('ي')
    if s1 == s2:
        return True
    if abs(len(s1) - len(s2)) > 1:
        return False
    if len(s1) < 5 or len(s2) < 5:
        return False
    edits = 0
    i, j = 0, 0
    while i < len(s1) and j < len(s2):
        if s1[i] != s2[j]:
            edits += 1
            if edits > 1:
                return False
            if len(s1) > len(s2):
                i += 1
            elif len(s2) > len(s1):
                j += 1
            else:
                i += 1
                j += 1
        else:
            i += 1
            j += 1
    return True

def words_match(w1, w2, allow_fuzzy=False):
    if not w1 or not w2:
        return False
    if w1 == w2:
        return True
    nw1 = w1.rstrip('ي')
    nw2 = w2.rstrip('ي')
    if nw1 == nw2:
        return True
    sw1 = nw1[2:] if nw1.startswith('ال') and len(nw1) >= 4 else nw1
    sw2 = nw2[2:] if nw2.startswith('ال') and len(nw2) >= 4 else nw2
    if sw1 == sw2:
        return True
    if allow_fuzzy and is_one_edit_apart(sw1, sw2):
        return True
    return False

def _extract_all_words(raw, strip_leading_title):
    cleaned = normalize_arabic(raw).replace('ذ', 'ز').replace('ظ', 'ض')
    if strip_leading_title:
        cleaned = re.sub(r'^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د)[\.\/\\\s\-_]+', '', cleaned)
        cleaned = re.sub(r'^[\.\/\\\-_]+', '', cleaned)
    cleaned = cleaned.replace('عيد التواب', 'عبدالتواب').replace('عبد ', 'عبد').replace('ابو ', 'ابو').replace('بن ', 'بن')
    cleaned = re.sub(r'[\.\/\\\s\-_()]+', ' ', cleaned).strip()
    return [w for w in cleaned.split() if len(w) >= 2]

def score_treasury_match(desc, cust_name):
    if not desc or not cust_name:
        return 0
    raw_nd = normalize_arabic(desc)
    resolved_desc = TREASURY_CUSTOMER_ALIASES.get(raw_nd, desc)
    nd = normalize_arabic(resolved_desc)
    nc = normalize_arabic(cust_name)
    if not nd or not nc:
        return 0

    if nd == nc or (nd != raw_nd and nd == nc):
        return 100

    strip_prefix = lambda s: re.sub(
        r'^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د|مزرعة|مزرعه|شركة|شركه|محطة|محطه|مصنع|معمل|معرض)[\.\/\\\s\-_]+',
        '',
        s
    ).strip()
    sd = strip_prefix(nd)
    sc = strip_prefix(nc)
    if sd and sc and (sd == sc or words_match(sd, sc, allow_fuzzy=False)):
        return 92

    has_parens_or_dash = '(' in resolved_desc or ' - ' in resolved_desc
    cd = clean_arabic_matching(resolved_desc)
    cc = clean_arabic_matching(cust_name)
    if not has_parens_or_dash and cd and cc and (cd == cc or words_match(cd, cc, allow_fuzzy=False)):
        return 90

    bd = normalize_arabic(resolved_desc.split('(')[0].strip())
    bc = normalize_arabic(cust_name.split('(')[0].strip())
    if not has_parens_or_dash and bd and bc and (bd == bc or sd == bc or bd == sc or words_match(bd, bc, allow_fuzzy=False)):
        return 88

    if any(k in nd or k in nc for k in GENERIC_ENTITIES):
        return 0

    all_desc_words = _extract_all_words(resolved_desc, True)
    cc_words = [w for w in cc.split() if len(w) >= 2]

    if not has_parens_or_dash and len(all_desc_words) >= 2 and len(cc_words) >= 2:
        m_count = 0
        min_len = min(len(all_desc_words), len(cc_words))
        for i in range(min_len):
            is_last = (i == min_len - 1 and i >= 2)
            if words_match(all_desc_words[i], cc_words[i], allow_fuzzy=is_last):
                m_count += 1
            else:
                break
        if m_count >= 2 and m_count == len(all_desc_words):
            return 86 if m_count == len(cc_words) else 82

    all_cust_words = _extract_all_words(cust_name, False)
    if len(all_desc_words) >= 2 and len(all_cust_words) >= 2:
        matched_tokens = 0
        used = set()
        for i, dw in enumerate(all_desc_words):
            is_fuzzy = (i >= 2)
            for idx, cw in enumerate(all_cust_words):
                if idx not in used and words_match(dw, cw, allow_fuzzy=is_fuzzy):
                    matched_tokens += 1
                    used.add(idx)
                    break
        if matched_tokens >= 2 and matched_tokens == len(all_desc_words):
            if matched_tokens == len(all_cust_words):
                return 84
            same_first = len(cc_words) > 0 and words_match(all_desc_words[0], cc_words[0], allow_fuzzy=False)
            branch_plus_prefix = (
                len(all_desc_words) >= 3 and len(cc_words) >= 2
                and words_match(all_desc_words[1], cc_words[0], allow_fuzzy=False)
                and words_match(all_desc_words[2], cc_words[1], allow_fuzzy=False)
            )
            if same_first or branch_plus_prefix:
                return 72

    if len(all_desc_words) == 1 and len(all_desc_words[0]) >= 4 and all_desc_words[0] not in GENERIC_SINGLE_NAMES:
        if any(words_match(all_desc_words[0], w, allow_fuzzy=False) for w in cc_words):
            return 45

    d_words = [w for w in nd.split() if len(w) >= 2]
    c_words = [w for w in bc.split() if len(w) >= 2]
    if not has_parens_or_dash and len(d_words) >= 2 and (nc.startswith(nd + ' ') or bc.startswith(nd + ' ')):
        return 70
    if not has_parens_or_dash and len(c_words) >= 2 and nd == bc:
        return 85

    return 0

def match_treasury_to_customer(desc, cust_name):
    return score_treasury_match(desc, cust_name) > 0

def format_date(val):
    if not val:
        return ''
    if isinstance(val, (datetime.datetime, datetime.date)):
        return val.strftime('%Y-%m-%d')
    s = str(val).strip()
    if len(s) >= 10 and s[4] == '-' and s[7] == '-':
        return s[:10]
    return s

def get_year(val):
    if not val:
        return 0
    if isinstance(val, (datetime.datetime, datetime.date)):
        return val.year
    s = str(val).strip()
    if len(s) >= 4 and s[:4].isdigit():
        return int(s[:4])
    return 0

def get_current_week_window(ref_date=None):
    if ref_date is None:
        ref_date = datetime.datetime.now()
    elif isinstance(ref_date, str):
        ref_date = datetime.datetime.strptime(ref_date[:10], '%Y-%m-%d')
        
    day = ref_date.weekday() # 0: Mon, 1: Tue, 2: Wed, 3: Thu, 4: Fri, 5: Sat, 6: Sun
    hour = ref_date.hour
    
    # Weekly cycle: Wednesday to Tuesday.
    # Note: Automatic 7:00 PM Tuesday transition has been completely disabled per user requirement.
    # Weekly rollover is exclusively controlled manually via the "إنهاء الأسبوع ودخول أسبوع جديد" button.
    if day >= 2:
        # Wed(2), Thu(3), Fri(4), Sat(5), Sun(6)
        days_to_wed = day - 2
    else:
        # Mon(0), Tue(1) -> started previous Wednesday
        days_to_wed = day + 5
        
    start_date = ref_date.date() - datetime.timedelta(days=days_to_wed)
    end_date = start_date + datetime.timedelta(days=6)
    return start_date.strftime('%Y-%m-%d'), end_date.strftime('%Y-%m-%d')

def _wait_for_debounce(file_path, debounce_seconds=2.0):
    """Waits until file mtime settles for debounce_seconds (max ~6s) to avoid racing Excel save."""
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


def _read_cashflow_sheets_via_temp(file_path):
    """Copies Excel workbook to %TEMP%, reads needed sheets, and closes wb immediately."""
    _wait_for_debounce(file_path)
    with tempfile.TemporaryDirectory(prefix='cashflow_xl_') as tmp_dir:
        tmp_path = os.path.join(tmp_dir, os.path.basename(file_path))
        last_err = None
        for attempt in range(4):
            try:
                shutil.copy2(file_path, tmp_path)
                break
            except PermissionError as exc:
                last_err = exc
                time.sleep(0.5 * (attempt + 1))
        else:
            raise PermissionError(f"Failed copying {file_path} after retries: {last_err}")

        wb = openpyxl.load_workbook(tmp_path, data_only=True, read_only=True)
        try:
            qabd_rows = list(wb['قبض'].iter_rows(values_only=True)) if 'قبض' in wb.sheetnames else []
            master_rows = list(wb['Master_Data'].iter_rows(values_only=True)) if 'Master_Data' in wb.sheetnames else []
            return qabd_rows, master_rows
        finally:
            wb.close()


def extract_cashflow():
    """
    Direct extraction solely from 'Master_Data' in 'شيت تحصيل.xlsm'.
    Eliminates all secondary sheets ('خط_سير', 'متابعة المحصل', 'عملاء الدورة', 'cash flow')
    to prevent customer drops or unintended filters.
    
    Master_Data columns:
    - Col B (index 1): Customer Name (اسم العميل)
    - Col C (index 2): Current Balance (الرصيد الحالي)
    - Col D (index 3): Last Payment Year (سنة آخر سداد)
    - Col E (index 4): Last Invoice Year (سنة آخر فاتورة)
    - Col H (index 7): Due Date (تاريخ التحصيل - محدث يدوياً من المستخدم)
    - Col I (index 8): Status (حالة العميل)
    - Col K (index 10): Today Status (حالة اليوم)
    - Col M (index 12): Notes (ملاحظات - محدثة يدوياً من المستخدم)
    """
    if not os.path.exists(EXCEL_FILE):
        print(f"Error: {EXCEL_FILE} does not exist")
        return False

    qabd_rows, master_rows = _read_cashflow_sheets_via_temp(EXCEL_FILE)

    config_path = os.path.join(PUBLIC_DIR, 'cashflow_config.json')
    existing_config = {
        "weeklyGoal": 4000000,
        "fixedAmounts": {},
        "notes": {},
        "pinnedCustomers": {},
        "previousWeek": None
    }
    if os.path.exists(config_path):
        try:
            with open(config_path, 'r', encoding='utf-8') as f:
                existing_config = json.load(f)
        except Exception as e:
            print("Could not read existing config:", e)

    pinned_customers = existing_config.get("pinnedCustomers", {})
    fixed_amounts = existing_config.get("fixedAmounts", {})
    notes = existing_config.get("notes", {})

    # 1. Load active week treasury transactions dynamically via shared resilient fetcher:
    # Uses shallow Git mirror (zero API rate limit), authenticated paginated REST API fallback,
    # live today overlay, and ironclad per-date cache preservation so past days are never wiped.
    data_path = os.path.join(PUBLIC_DIR, 'cashflow_data.json')
    dist_data_path = os.path.join(DIST_DIR, 'cashflow_data.json')
    # Never roll over automatically on Wednesday: keep Firestore / cached open cycle until End Week button is clicked.
    week_start, week_end = get_active_cashflow_week_window(
        cache_paths=[data_path, dist_data_path],
        fallback_fn=get_current_week_window,
    )
    existing_weekly_tx, _tx_meta = assemble_weekly_treasury_transactions(
        week_start,
        week_end,
        cache_paths=[data_path, dist_data_path],
        default_type='خزينة',
    )
    print(f"Active cycle window: {week_start} -> {week_end}")
    print(f"Total authentic weekly treasury transactions assembled: {len(existing_weekly_tx)}, sum = {sum(t['amount'] for t in existing_weekly_tx)}")

    # 2. Extract actual collections from 'قبض' sheet in 'شيت تحصيل.xlsm' for the active week
    sheet_collections = {}
    sheet_cash_amt = 0.0
    if qabd_rows:
        for r in qabd_rows[1:]:
            if r and len(r) > 2 and r[0] and r[1] and r[2]:
                q_name = str(r[0]).strip()
                q_date = format_date(r[1])
                q_amt = float(r[2]) if r[2] is not None and isinstance(r[2], (int, float)) else 0.0
                if q_amt > 0 and q_date and week_start <= q_date <= week_end:
                    norm_q = normalize_arabic(q_name)
                    if 'النور نقد' in norm_q or 'نقديه النور' in norm_q or 'نقدية النور' in norm_q or 'نقدي النور' in norm_q or norm_q in ('النور', 'معلف النور'):
                        continue
                    if norm_q in ('عميل نقدي', 'عميل نقدى', 'نقدي', 'نقدى', 'كاش', 'مبيعات نقدية'):
                        sheet_cash_amt += q_amt
                        continue
                    sheet_collections[norm_q] = sheet_collections.get(norm_q, 0.0) + q_amt

    # 2.5 Index Master_Data - The ONLY authoritative sheet
    master_dict = {}
    master_names_list = []
    master_names_set = set()
    master_customers_list = []

    if master_rows:
        for r in master_rows[1:]:
            if r and len(r) > 2 and r[1]:
                m_name = str(r[1]).strip()
                norm = normalize_arabic(m_name)
                if not norm:
                    continue
                m_bal = float(r[2]) if r[2] is not None and isinstance(r[2], (int, float)) else 0.0
                pay_yr = get_year(r[3]) if len(r) > 3 else 0
                inv_yr = get_year(r[4]) if len(r) > 4 else 0
                m_due = format_date(r[7]) if len(r) > 7 else ''
                status = str(r[8]).strip() if len(r) > 8 and r[8] else ''
                today_status = str(r[10]).strip() if len(r) > 10 and r[10] else ''
                m_note = str(r[12]).strip() if len(r) > 12 and r[12] else ''

                is_khalis = ('عميل خالص' in status) or ('خالص' in today_status) or ('تم التصفية' in m_note)
                is_active_2026 = (pay_yr >= 2026 or inv_yr >= 2026)

                master_dict[norm] = {
                    'name': m_name,
                    'balance': m_bal,
                    'dueDate': m_due,
                    'notes': m_note,
                    'isKhalis': is_khalis,
                    'isActive2026': is_active_2026,
                    'lastPaymentYear': pay_yr,
                    'lastInvoiceYear': inv_yr,
                }

    # Map each collection in sheet_collections strictly to ONE customer in master_dict
    matched_sheet_collections = {}
    for sq_norm, sq_amt in sheet_collections.items():
        if sq_norm in master_dict:
            matched_sheet_collections[sq_norm] = matched_sheet_collections.get(sq_norm, 0.0) + sq_amt
        else:
            best_match = None
            best_score = 0
            for m_norm, m_info in master_dict.items():
                sc = score_treasury_match(sq_norm, m_info['name'])
                if sc > best_score:
                    best_score = sc
                    best_match = m_norm
            if best_match:
                matched_sheet_collections[best_match] = matched_sheet_collections.get(best_match, 0.0) + sq_amt

    # Populate master_customers_list and update master_dict with collectedFromSheet
    for norm, m_info in master_dict.items():
        m_name = m_info['name']
        # User instruction: sheet 'قبض' is for comparison only; official collections come strictly from Treasury vouchers!
        sheet_amt = 0.0
        m_info['collectedFromSheet'] = sheet_amt

        is_expense = any(k in norm for k in ['ريع نقل', 'سولار', 'مصاريف', 'مرتبات', 'كهرباء', 'مياه', 'صيانة', 'بوفيه', 'ادوات', 'ايجار', 'ايراد'])
        if not is_expense and m_name:
            master_names_list.append(m_name)
            master_names_set.add(norm)
            master_customers_list.append({
                'customerName': m_name,
                'currentBalance': m_info['balance'],
                'dueDate': m_info['dueDate'],
                'notes': m_info['notes'],
                'isActive2026': m_info['isActive2026'],
                'isKhalis': m_info['isKhalis'],
                'collectedFromSheet': sheet_amt,
            })

    def get_sheet_collection(c_name, c_norm):
        return 0.0

    # 3. Extract baseline customers strictly from Master_Data for current cycle window
    # Resolve each treasury tx to AT MOST ONE highest-scoring customer (never pollute relatives/namesakes)
    matched_treasury_norms = set()
    for tx in existing_weekly_tx:
        tx_desc = tx.get('description', '')
        tx_date = str(tx.get('date', '') or datetime.date.today().strftime('%Y-%m-%d'))[:10]
        scored = []
        best_score = 0
        for m_norm, m_info in master_dict.items():
            sc = score_treasury_match(tx_desc, m_info['name'])
            if sc > 0:
                scored.append((m_norm, m_info, sc))
                if sc > best_score:
                    best_score = sc
        if best_score <= 0:
            continue
        top = [item for item in scored if item[2] == best_score]
        active_top = [item for item in top if (not item[1]['isKhalis'] and item[1]['balance'] > 0)]
        if best_score < 85 and (len(active_top) >= 2 or (len(active_top) == 0 and len(top) >= 2)):
            continue

        def _date_diff_days(due_str):
            try:
                if due_str and len(due_str) >= 10:
                    d1 = datetime.datetime.strptime(due_str[:10], '%Y-%m-%d')
                    d2 = datetime.datetime.strptime(tx_date, '%Y-%m-%d')
                    return abs((d1 - d2).days)
            except Exception:
                pass
            return 9999

        top.sort(key=lambda item: (
            0 if (not item[1]['isKhalis'] and item[1]['balance'] > 0) else 1,
            _date_diff_days(item[1]['dueDate']),
            -item[1]['balance']
        ))
        matched_treasury_norms.add(top[0][0])

    data_rows = []

    for norm, m_info in master_dict.items():
        m_name = m_info['name']
        bal = m_info['balance']
        due = m_info['dueDate']
        m_note = m_info['notes']
        is_khalis = m_info['isKhalis']
        is_active_2026 = m_info['isActive2026']

        is_pinned = bool(pinned_customers.get(m_name, False))
        sheet_amt = get_sheet_collection(m_name, norm)
        has_paid = (
            sheet_amt > 0 or
            norm in matched_treasury_norms
        )

        # Exclusion 1: Settled accounts (عميل خالص / تم التصفية) unless customer paid this week or is pinned
        if is_khalis and not has_paid and not is_pinned:
            continue

        # Exclusion 2: Must have balance >= 5000 EGP unless customer paid this week or is pinned
        if bal < 5000 and not has_paid and not is_pinned:
            continue

        # Exclusion 3: Must be active in 2026 unless customer paid this week or is pinned
        if not is_active_2026 and not has_paid and not is_pinned:
            continue

        # Due Date Rule: Due date in Master_Data (Col H) must fall on or before week_end
        is_due_this_week = bool(due and due <= week_end)

        if not is_due_this_week and not has_paid and not is_pinned:
            continue

        # Determine expected amount:
        # 1. Manual user override applies across weeks ONLY when pinned
        # 2. Unexpected payer who paid during week but wasn't due gets 0.0
        # 3. Otherwise current balance is the baseline target
        if is_pinned and m_name in fixed_amounts:
            expected = max(0.0, float(fixed_amounts[m_name]))
        elif not is_due_this_week and has_paid:
            expected = 0.0
        else:
            expected = max(0.0, bal)

        # Notes: Always take live notes from Master_Data (Excel sheet) so sheet edits update immediately!
        note = m_note if m_note is not None else ''
        notes[m_name] = note

        data_rows.append({
            'customerName': m_name,
            'normalizedName': norm,
            'currentBalance': bal,
            'expectedAmount': expected,
            'collectedFromSheet': sheet_amt,
            'dueDate': due,
            'rate': 0.0,
            'status': 'لم يسدد',
            'remaining': expected,
            'notes': note,
            'isPinned': is_pinned
        })

    # 4. Ensure permanent Cash Customer exists and is pinned
    CASH_CUSTOMER_NAME = "عميل نقدي (كاش)"
    pinned_customers[CASH_CUSTOMER_NAME] = True
    has_cash_cust = any(r['customerName'] == CASH_CUSTOMER_NAME or 'نقدي' in r['customerName'] for r in data_rows)
    if not has_cash_cust:
        cash_exp = fixed_amounts.get(CASH_CUSTOMER_NAME, 0.0)
        cash_note = notes.get(CASH_CUSTOMER_NAME, 'مبيعات وتحصيلات نقدية أسبوعية (كاش)')
        data_rows.append({
            'customerName': CASH_CUSTOMER_NAME,
            'normalizedName': normalize_arabic(CASH_CUSTOMER_NAME),
            'currentBalance': 0.0,
            'expectedAmount': cash_exp,
            'collectedFromSheet': sheet_cash_amt,
            'dueDate': '',
            'rate': 1.0 if cash_exp == 0 else 0.0,
            'status': 'مكتمل' if cash_exp == 0 else 'لم يسدد',
            'remaining': 0.0,
            'notes': cash_note,
            'isPinned': True
        })
        fixed_amounts[CASH_CUSTOMER_NAME] = cash_exp
        if CASH_CUSTOMER_NAME not in notes:
            notes[CASH_CUSTOMER_NAME] = cash_note
    else:
        for r in data_rows:
            if r['customerName'] == CASH_CUSTOMER_NAME or 'نقدي' in r['customerName']:
                r['collectedFromSheet'] = max(r.get('collectedFromSheet', 0.0), sheet_cash_amt)

    # Sort customers: Pinned first, then by due date ascending, then balance descending
    def customer_sort_order(c):
        p_rank = 0 if c['isPinned'] else 1
        d_val = c['dueDate'] if c['dueDate'] else '9999-99-99'
        return (p_rank, d_val, -c['currentBalance'])

    data_rows.sort(key=customer_sort_order)
    for i, r in enumerate(data_rows):
        r['index'] = i + 1

    existing_config["pinnedCustomers"] = pinned_customers
    # Keep permanent fixed amounts ONLY for pinned weekly-installment customers so non-pinned edits never pollute future weeks
    existing_config["fixedAmounts"] = {
        k: v for k, v in fixed_amounts.items() if pinned_customers.get(k, False)
    }
    existing_config["notes"] = notes
    existing_config["updatedAt"] = datetime.datetime.now().isoformat()

    os.makedirs(PUBLIC_DIR, exist_ok=True)
    with open(config_path, 'w', encoding='utf-8') as f:
        json.dump(existing_config, f, ensure_ascii=False, indent=2)

    total_expected = sum(r['expectedAmount'] for r in data_rows)
    total_collected = sum(r['collectedFromSheet'] for r in data_rows)

    summary = {
        'reportDate': datetime.date.today().strftime('%Y-%m-%d'),
        'generatedAt': datetime.datetime.now().isoformat(),
        'weekStart': week_start,
        'weekEnd': week_end,
        'weeklyGoal': existing_config.get('weeklyGoal', 4000000),
        'totalExpected': total_expected,
        'totalCollected': total_collected,
        'customerCount': len(data_rows),
        'remainingToTarget': max(0, existing_config.get('weeklyGoal', 4000000) - total_collected),
        'collectionRate': (total_collected / total_expected) if total_expected > 0 else 0.0,
        'masterCustomerNames': master_names_list,
        'masterCustomers': master_customers_list,
        'weeklyTreasuryTransactions': existing_weekly_tx,
        'customers': data_rows
    }

    with open(data_path, 'w', encoding='utf-8') as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    if os.path.exists(DIST_DIR):
        with open(os.path.join(DIST_DIR, 'cashflow_config.json'), 'w', encoding='utf-8') as f:
            json.dump(existing_config, f, ensure_ascii=False, indent=2)
        with open(os.path.join(DIST_DIR, 'cashflow_data.json'), 'w', encoding='utf-8') as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)

    print(f"Successfully extracted {len(data_rows)} cashflow customers solely from Master_Data. Total expected: {total_expected:,.2f} EGP")
    return True

if __name__ == '__main__':
    extract_cashflow()
