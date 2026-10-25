"""DeepSeek 小鯨魚記帳核心：定價、峰谷判定、餘額查詢與 SQLite 帳本。

移植自 DSH 小鯨魚記帳掛件（MeteorNOX/DeepSeek-Balance-Whale-Widget, MIT）的
``lib/index.js`` 與 ``lib/accounting.mjs``。agent 端（``__init__.py`` 的 hook）與
gateway 端（``dashboard/plugin_api.py`` 的路由）共用這一個模組；兩者可能跑在不同
process，所以帳本用 SQLite（WAL）而不是 JSON 檔。
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Optional

PLUGIN_ID = "deepseek-whale"
BALANCE_URL = "https://api.deepseek.com/user/balance"
BALANCE_TTL_S = 25
RECORD_KEEP_DAYS = 90
RECORD_KEEP_MAX = 20000
BJ = timezone(timedelta(hours=8))

# ===== 定價（帳戶幣別 / 百萬 token）：[空閒時段價, 高峰時段價] =====
# 人民幣：https://api-docs.deepseek.com/zh-cn/quick_start/pricing（原倉庫 2026-09-19 複核）
# 美元：  https://api-docs.deepseek.com/quick_start/pricing（2026-10-24 查）
#        高峰 UTC 01–04、06–10 = 北京 9–12、14–18，週末與中國法定節假日全天空閒，和人民幣規則相同。
CNY_BASE = {"hit": (0.02, 0.04), "miss": (1.0, 2.0), "out": (4.0, 8.0)}
CNY_PRO = {"hit": (0.15, 0.30), "miss": (4.5, 9.0), "out": (13.5, 27.0)}
USD_BASE = {"hit": (0.003, 0.006), "miss": (0.15, 0.30), "out": (0.6, 1.2)}
USD_PRO = {"hit": (0.022, 0.044), "miss": (0.66, 1.32), "out": (1.98, 3.96)}


def _table(base: dict, pro: dict) -> dict:
    return {
        "deepseek-v4-pro": pro,
        "deepseek-flash": base,
        "deepseek-v4-flash-vision-exp": base,  # 舊名已下線，按 Flash 價計費
        "deepseek-v4-flash": base,
        "_default": base,
    }


PRICING = {"CNY": _table(CNY_BASE, CNY_PRO), "USD": _table(USD_BASE, USD_PRO)}
CURRENCIES = tuple(PRICING)
SYMBOLS = {"CNY": "¥", "USD": "$"}
MODEL_LABELS = {
    "deepseek-flash": "DeepSeek-V4.1-Flash",
    "deepseek-v4-flash": "DeepSeek-V4-Flash（同 V4.1 Flash）",
    "deepseek-v4-flash-vision-exp": "DeepSeek-V4-Flash-Vision（同 V4.1 Flash）",
    "deepseek-v4-pro": "DeepSeek-V4-Pro",
}

# ===== 峰谷時段 =====
# 高峰：北京時間週一至週五（不含法定節假日）9:00–12:00、14:00–18:00；其餘為空閒。
# 2026-08-23 起週末全天谷價；2026-09-19 起法定節假日全天谷價。
PEAK_HOURS = ((9, 12), (14, 18))
WEEKEND_VALLEY_FROM = int(datetime(2026, 8, 22, 16, tzinfo=timezone.utc).timestamp())
HOLIDAY_VALLEY_FROM = int(datetime(2026, 9, 18, 16, tzinfo=timezone.utc).timestamp())
# 只列放假日期（調休上班日都落在週末，本來就是谷價）。每年 11 月國務院發布次年安排後需補上。
HOLIDAY_VALLEY = frozenset(
    [
        "2026-01-01", "2026-01-02", "2026-01-03",
        "2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
        "2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
        "2026-04-04", "2026-04-05", "2026-04-06",
        "2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05",
        "2026-06-19", "2026-06-20", "2026-06-21",
        "2026-09-25", "2026-09-26", "2026-09-27",
        "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04",
        "2026-10-05", "2026-10-06", "2026-10-07",
    ]
)

_Q8 = Decimal("0.00000001")


def money(x: Any) -> Decimal:
    """金額統一 8 位小數定點（對應原版 accounting.mjs 的定點運算）。"""
    return Decimal(str(x or 0)).quantize(_Q8, rounding=ROUND_HALF_UP)


def bj_day(ts: Optional[float] = None) -> str:
    return datetime.fromtimestamp(time.time() if ts is None else ts, BJ).strftime("%Y-%m-%d")


def is_peak(ts: Optional[float] = None) -> bool:
    n = int(time.time() if ts is None else ts)
    bj = datetime.fromtimestamp(n, BJ)
    if n >= WEEKEND_VALLEY_FROM and bj.weekday() >= 5:
        return False
    if n >= HOLIDAY_VALLEY_FROM and bj.strftime("%Y-%m-%d") in HOLIDAY_VALLEY:
        return False
    return any(start <= bj.hour < end for start, end in PEAK_HOURS)


def next_peak_change(ts: Optional[float] = None) -> Optional[int]:
    """下一個峰谷切換時刻（epoch 秒）；只掃北京時間 0/9/12/14/18 點邊界，12 天內必有。"""
    n = int(time.time() if ts is None else ts)
    cur = is_peak(n)
    day0 = datetime.fromtimestamp(n, BJ).replace(hour=0, minute=0, second=0, microsecond=0)
    for d in range(13):
        for edge in (0, 9, 12, 14, 18):
            cand = int((day0 + timedelta(days=d, hours=edge)).timestamp())
            if cand > n + 1 and is_peak(cand) != cur:
                return cand
    return None


def price_for(model: str, currency: str = "CNY") -> dict:
    table = PRICING.get(currency, PRICING["CNY"])
    m = (model or "").lower()
    for key in sorted(table, key=len, reverse=True):
        if key != "_default" and key in m:
            return table[key]
    return table["_default"]


def model_label(model: str) -> str:
    m = (model or "").lower()
    for key in sorted(MODEL_LABELS, key=len, reverse=True):
        if key in m:
            return MODEL_LABELS[key]
    return model or "unknown"


def is_deepseek(provider: str = "", base_url: str = "", model: str = "") -> bool:
    p = (provider or "").lower()
    return p == "deepseek" or p.startswith("deepseek/") or "api.deepseek.com" in (base_url or "").lower() or (
        not p and (model or "").lower().startswith("deepseek")
    )


def cost_for(model: str, usage: dict, ts: Optional[float] = None, currency: str = "CNY") -> tuple[Decimal, int]:
    """依 Hermes 的 CanonicalUsage 算一次請求的花費（帳戶幣別）。

    ``input_tokens`` 已扣除快取命中；``output_tokens`` 已含 reasoning（不可重複計費）。
    """
    hit = int(usage.get("cache_read_tokens") or 0)
    miss = int(usage.get("input_tokens") or 0) + int(usage.get("cache_write_tokens") or 0)
    out = int(usage.get("output_tokens") or 0)
    return _cost(model, hit, miss, out, is_peak(ts), currency), hit + miss + out


def _cost(model: str, hit: int, miss: int, out: int, peak: bool, currency: str) -> Decimal:
    p = price_for(model, currency)
    slot = 1 if peak else 0
    cost = (
        Decimal(hit) * Decimal(str(p["hit"][slot]))
        + Decimal(miss) * Decimal(str(p["miss"][slot]))
        + Decimal(out) * Decimal(str(p["out"][slot]))
    ) / Decimal(1_000_000)
    return money(cost)


# ===== 幣別 =====
# 設定 currency = auto（預設）時跟著餘額介面回傳的幣別走；也可以在設定頁強制 USD / CNY。
_currency_cache: dict = {}


def configured_currency() -> str:
    """設定頁的幣別（auto / USD / CNY）。hook 每筆請求都會問，30 秒快取一次設定檔。"""
    hit = _currency_cache.get("cfg")
    if hit and time.time() - hit[0] < 30:
        return hit[1]
    value = "auto"
    try:
        from hermes_cli.config import load_config_readonly

        cfg = load_config_readonly() or {}
        raw = ((((cfg.get("plugins") or {}).get("entries") or {}).get(PLUGIN_ID) or {}).get("settings") or {}).get("currency")
        value = str(raw or "auto").upper() if str(raw or "").upper() in CURRENCIES else "auto"
    except Exception:
        pass
    _currency_cache["cfg"] = (time.time(), value)
    return value


def resolve_currency() -> str:
    """帳本用的幣別：設定指定的優先，其次是最近一次查到的餘額幣別，都沒有就人民幣。"""
    cfg = configured_currency()
    if cfg in CURRENCIES:
        return cfg
    row = ledger().execute("SELECT v FROM kv WHERE k='balance_currency'").fetchone()
    return row["v"] if row and row["v"] in CURRENCIES else "CNY"


def ensure_ledger_currency() -> str:
    """帳本幣別和目前幣別不同時（第一次查到美元餘額、或設定改了），用新價目表把保留中的
    逐筆記錄全部重算，並依記錄重建逐日彙總。每筆都存了 token 數和峰谷，所以能精確重算。"""
    cur = resolve_currency()
    conn = ledger()
    row = conn.execute("SELECT v FROM kv WHERE k='ledger_currency'").fetchone()
    if row and row["v"] == cur:
        return cur
    with _write_tx(conn):
        row = conn.execute("SELECT v FROM kv WHERE k='ledger_currency'").fetchone()
        if row and row["v"] == cur:  # 別的 process 剛重算完
            return cur
        daily: dict[str, dict] = {}
        for r in conn.execute("SELECT * FROM records").fetchall():
            c = _cost(r["model"], r["cache_tokens"] or 0, r["input_tokens"] or 0, r["output_tokens"] or 0, bool(r["peak"]), cur)
            conn.execute("UPDATE records SET cost=? WHERE id=?", (str(c), r["id"]))
            toks = (r["cache_tokens"] or 0) + (r["input_tokens"] or 0) + (r["output_tokens"] or 0)
            d = daily.setdefault(r["day"], {"cost": Decimal(0), "tokens": 0, "requests": 0, "by_model": {}})
            d["cost"] += c
            d["tokens"] += toks
            d["requests"] += 1
            e = d["by_model"].setdefault(r["model"], {"cost": Decimal(0), "tokens": 0})
            e["cost"] += c
            e["tokens"] += toks
        # 超過記錄保留期（90 天）的逐日彙總沒有明細可重算，舊幣別的數字不能混著顯示，只好移除
        conn.execute("DELETE FROM daily")
        for day, d in daily.items():
            conn.execute(
                "INSERT INTO daily (day, cost, tokens, requests, by_model) VALUES (?,?,?,?,?)",
                (
                    day, str(d["cost"]), d["tokens"], d["requests"],
                    json.dumps({m: {"cost": str(e["cost"]), "tokens": e["tokens"]} for m, e in d["by_model"].items()}),
                ),
            )
        conn.execute(
            "INSERT INTO kv (k, v) VALUES ('ledger_currency', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (cur,)
        )
    return cur


# ===== 餘額 =====
_balance_cache: dict[str, Any] = {}
_balance_lock = threading.Lock()


def _pick_balance_info(infos: list) -> Optional[dict]:
    """帳戶可能同時有多個幣別的餘額：設定指定幣別就用它；auto 時取餘額最多的那個。"""
    if not infos:
        return None
    cfg = configured_currency()
    if cfg in CURRENCIES:
        match = next((i for i in infos if str(i.get("currency", "")).upper() == cfg), None)
        if match:
            return match

    def total(i):
        try:
            return float(i.get("total_balance") or 0)
        except (TypeError, ValueError):
            return 0.0

    return max(infos, key=total)


def fetch_balance(api_key: Optional[str], *, force: bool = False) -> dict:
    """查 DeepSeek /user/balance。25 秒快取；暫時性網路錯誤沿用上次成功值。"""
    if not api_key:
        return {"ok": False, "code": "NO_KEY", "error": "未設定 DEEPSEEK_API_KEY"}
    tag = hashlib.sha256(api_key.encode()).hexdigest()[:24]
    with _balance_lock:
        hit = _balance_cache.get(tag)
        if hit and not force and time.time() - hit["_at"] < BALANCE_TTL_S:
            return hit["data"]
    req = urllib.request.Request(
        BALANCE_URL, headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as res:
            data = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code >= 500 and hit:  # 伺服器暫時性故障：和網路抖動一樣沿用最近餘額
            return {**hit["data"], "stale": True}
        return {"ok": False, "code": "HTTP", "transient": err.code >= 500, "error": f"HTTP {err.code}"}
    except Exception as err:  # 網路抖動：有舊值就沿用
        if hit:
            return {**hit["data"], "stale": True}
        return {"ok": False, "code": "NET", "transient": True, "error": str(err)[:200]}
    infos = (data or {}).get("balance_infos") or []
    info = _pick_balance_info(infos)
    if not info or info.get("total_balance") is None:
        return {"ok": False, "code": "SHAPE", "error": "餘額介面回傳結構異常"}

    def num(v):
        try:
            return float(v)
        except (TypeError, ValueError):
            return None

    result = {
        "ok": True,
        "total": num(info.get("total_balance")),
        "granted": num(info.get("granted_balance")),
        "topped_up": num(info.get("topped_up_balance")),
        "currency": str(info.get("currency") or "CNY").upper(),
        "available": bool(data.get("is_available", True)),
        "account_tag": tag,
        "updated_at": int(time.time()),
    }
    with _balance_lock:
        _balance_cache[tag] = {"_at": time.time(), "data": result}
    return result


# ===== 帳本 =====
_SCHEMA = """
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  day TEXT NOT NULL,
  session_id TEXT,
  turn_id TEXT,
  model TEXT,
  peak INTEGER,
  input_tokens INTEGER, cache_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
  cost TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS records_day ON records(day);
CREATE TABLE IF NOT EXISTS daily (
  day TEXT PRIMARY KEY,
  cost TEXT NOT NULL DEFAULT '0',
  tokens INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  by_model TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS balance_obs (
  account TEXT NOT NULL,
  day TEXT NOT NULL,
  first_balance TEXT, last_balance TEXT,
  spent TEXT NOT NULL DEFAULT '0',
  recharged TEXT NOT NULL DEFAULT '0',
  updated_at INTEGER,
  PRIMARY KEY (account, day)
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
"""


def open_ledger() -> sqlite3.Connection:
    try:
        from plugins.plugin_storage import plugin_db

        conn = plugin_db(PLUGIN_ID, "ledger.db")
    except ImportError:  # 在 Hermes 以外跑單元測試時
        import os
        import tempfile

        path = os.environ.get("DSW_LEDGER") or os.path.join(tempfile.gettempdir(), "dsw-ledger.db")
        conn = sqlite3.connect(path, check_same_thread=False, timeout=10)
        conn.execute("PRAGMA journal_mode=WAL")
    conn.row_factory = sqlite3.Row
    conn.executescript(_SCHEMA)
    return conn


_conn_local = threading.local()


def _home_key() -> str:
    """目前 profile 的 HERMES_HOME。plugin_data_dir 會跟著 profile 走，連線不能跨 profile 共用。"""
    try:
        from hermes_constants import get_hermes_home

        return str(get_hermes_home())
    except Exception:
        return ""


@contextlib.contextmanager
def _write_tx(conn: sqlite3.Connection):
    """BEGIN IMMEDIATE：先拿寫鎖再讀。gateway 與 `hermes chat` 等多個 process 同時記帳時，
    讀-改-寫（daily 彙總、by_model JSON）不會互相蓋掉。"""
    if conn.in_transaction:
        conn.commit()
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


def ledger() -> sqlite3.Connection:
    """每個執行緒、每個 profile 各一條連線（multiplex gateway 會在同一條執行緒上跑不同 profile）。"""
    conns = getattr(_conn_local, "conns", None)
    if conns is None:
        conns = _conn_local.conns = {}
    key = _home_key()
    conn = conns.get(key)
    if conn is None:
        conn = conns[key] = open_ledger()
    return conn


def record_usage(
    model: str, usage: dict, *, session_id: str = "", turn_id: str = "", ts: Optional[float] = None
) -> dict:
    ts = time.time() if ts is None else ts
    currency = ensure_ledger_currency()
    cost, tokens = cost_for(model, usage, ts, currency)
    day = bj_day(ts)
    peak = is_peak(ts)
    conn = ledger()
    with _write_tx(conn):
        conn.execute(
            "INSERT INTO records (ts, day, session_id, turn_id, model, peak, input_tokens, cache_tokens,"
            " output_tokens, reasoning_tokens, cost) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (
                int(ts), day, session_id, turn_id, model, int(peak),
                int(usage.get("input_tokens") or 0) + int(usage.get("cache_write_tokens") or 0),
                int(usage.get("cache_read_tokens") or 0),
                int(usage.get("output_tokens") or 0),
                int(usage.get("reasoning_tokens") or 0),
                str(cost),
            ),
        )
        row = conn.execute("SELECT * FROM daily WHERE day=?", (day,)).fetchone()
        by_model = json.loads(row["by_model"]) if row else {}
        entry = by_model.get(model) or {"cost": "0", "tokens": 0}
        entry = {"cost": str(money(entry["cost"]) + cost), "tokens": int(entry["tokens"]) + tokens}
        by_model[model] = entry
        conn.execute(
            "INSERT INTO daily (day, cost, tokens, requests, by_model) VALUES (?,?,?,?,?)"
            " ON CONFLICT(day) DO UPDATE SET cost=excluded.cost, tokens=excluded.tokens,"
            " requests=excluded.requests, by_model=excluded.by_model",
            (
                day,
                str(money(row["cost"] if row else 0) + cost),
                (row["tokens"] if row else 0) + tokens,
                (row["requests"] if row else 0) + 1,
                json.dumps(by_model, ensure_ascii=False),
            ),
        )
    _prune(conn)
    return {"cost": float(cost), "tokens": tokens, "peak": peak, "day": day, "model": model, "currency": currency}


def _prune(conn: sqlite3.Connection) -> None:
    """保留期清理一天跑一次就好（記在 kv.last_prune），不必每筆 API 請求都掃。"""
    today = bj_day()
    row = conn.execute("SELECT v FROM kv WHERE k='last_prune'").fetchone()
    if row and row["v"] == today:
        return
    cutoff = bj_day(time.time() - RECORD_KEEP_DAYS * 86400)
    with conn:
        conn.execute(
            "INSERT INTO kv (k, v) VALUES ('last_prune', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (today,)
        )
        conn.execute("DELETE FROM records WHERE day < ?", (cutoff,))
        conn.execute(
            "DELETE FROM records WHERE id <= (SELECT id FROM records ORDER BY id DESC LIMIT 1 OFFSET ?)",
            (RECORD_KEEP_MAX,),
        )
        conn.execute("DELETE FROM daily WHERE day < ?", (bj_day(time.time() - 365 * 86400),))


def observe_balance(bal: dict) -> dict:
    """餘額觀測記帳：下降累計為「已觀測消費」，上升（充值 / 贈金）另記，不沖掉已有消費。"""
    if not bal.get("ok") or bal.get("total") is None or bal.get("stale"):
        return {}
    currency = str(bal.get("currency") or "CNY").upper()
    # 幣別併進帳戶鍵：CNY / USD 餘額跳換時當成不同帳戶，不會把差額記成消費（原版 #13）
    account, day, total = f'{bal["account_tag"]}:{currency}', bj_day(), money(bal["total"])
    conn = ledger()
    with _write_tx(conn):
        conn.execute(
            "INSERT INTO kv (k, v) VALUES ('balance_currency', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            (currency,),
        )
        # 舊版的帳戶鍵沒帶幣別：歸到目前的幣別，今天已累計的觀測消費不會歸零
        conn.execute(
            "UPDATE OR IGNORE balance_obs SET account = account || ':' || ? WHERE account = ?",
            (currency, bal["account_tag"]),
        )
        row = conn.execute(
            "SELECT * FROM balance_obs WHERE account=? AND day=?", (account, day)
        ).fetchone()
        if row is None:
            # 當天首次觀測：只有「昨天」有觀測才以昨天最後餘額為起點（跨午夜的消費歸到今天）；
            # 更早的觀測不能用，否則好幾天沒開 Hermes 期間的消費會全部灌進今天。
            yesterday = bj_day(time.time() - 86400)
            prev = conn.execute(
                "SELECT last_balance FROM balance_obs WHERE account=? AND day=?", (account, yesterday)
            ).fetchone()
            start = money(prev["last_balance"]) if prev else total
            spent = max(Decimal(0), start - total)
            recharged = max(Decimal(0), total - start)
            conn.execute(
                "INSERT INTO balance_obs VALUES (?,?,?,?,?,?,?)",
                (account, day, str(start), str(total), str(spent), str(recharged), int(time.time())),
            )
        else:
            delta = total - money(row["last_balance"])
            spent = money(row["spent"]) + (-delta if delta < 0 else 0)
            recharged = money(row["recharged"]) + (delta if delta > 0 else 0)
            conn.execute(
                "UPDATE balance_obs SET last_balance=?, spent=?, recharged=?, updated_at=?"
                " WHERE account=? AND day=?",
                (str(total), str(spent), str(recharged), int(time.time()), account, day),
            )
    return {"observed_spent": float(spent), "recharged_today": float(recharged)}


def usage_summary(days: int = 7) -> dict:
    currency = ensure_ledger_currency()
    conn = ledger()
    today = bj_day()
    rows = {
        r["day"]: r
        for r in conn.execute(
            "SELECT * FROM daily WHERE day >= ? ORDER BY day", (bj_day(time.time() - (days - 1) * 86400),)
        )
    }
    series = []
    for i in range(days - 1, -1, -1):
        d = bj_day(time.time() - i * 86400)
        r = rows.get(d)
        series.append(
            {"day": d, "cost": float(money(r["cost"])) if r else 0.0, "tokens": r["tokens"] if r else 0,
             "requests": r["requests"] if r else 0}
        )
    by_model: dict[str, dict] = {}
    for r in rows.values():
        for model, e in json.loads(r["by_model"]).items():
            agg = by_model.setdefault(model, {"model": model, "label": model_label(model), "cost": Decimal(0), "tokens": 0})
            agg["cost"] += money(e["cost"])
            agg["tokens"] += int(e["tokens"])
    today_row = rows.get(today)
    today_models = json.loads(today_row["by_model"]) if today_row else {}
    total = conn.execute("SELECT COALESCE(SUM(CAST(cost AS REAL)),0) c, COALESCE(SUM(tokens),0) t FROM daily").fetchone()
    obs = conn.execute(
        "SELECT SUM(CAST(spent AS REAL)) s, SUM(CAST(recharged AS REAL)) r FROM balance_obs WHERE day=? AND account LIKE ?",
        (today, f"%:{currency}"),
    ).fetchone()
    return {
        "currency": currency,
        "today": {
            "day": today,
            "cost": float(money(today_row["cost"])) if today_row else 0.0,
            "tokens": today_row["tokens"] if today_row else 0,
            "requests": today_row["requests"] if today_row else 0,
            "observed_spent": obs["s"],
            "recharged": obs["r"],
            "by_model": [
                {"model": m, "label": model_label(m), "cost": float(money(e["cost"])), "tokens": e["tokens"]}
                for m, e in sorted(today_models.items(), key=lambda kv: -float(kv[1]["cost"]))
            ],
        },
        "series": series,
        "week_by_model": [
            {**v, "cost": float(v["cost"])} for v in sorted(by_model.values(), key=lambda v: -v["cost"])
        ],
        "all_time": {"cost": round(total["c"], 8), "tokens": total["t"]},
    }


def list_days(limit: int = 90) -> list[dict]:
    return [
        {"day": r["day"], "cost": float(money(r["cost"])), "tokens": r["tokens"], "requests": r["requests"]}
        for r in ledger().execute("SELECT * FROM daily ORDER BY day DESC LIMIT ?", (limit,))
    ]


def list_records(day: str = "", query: str = "", limit: int = 500) -> list[dict]:
    sql, args = "SELECT * FROM records WHERE 1=1", []
    if day:
        sql += " AND day=?"
        args.append(day)
    if query:
        q = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        sql += " AND (LOWER(model) LIKE ? ESCAPE '\\' OR day LIKE ? ESCAPE '\\')"
        args += [f"%{q.lower()}%", f"%{q}%"]
    sql += " ORDER BY id DESC LIMIT ?"
    args.append(limit)
    return [
        {
            "ts": r["ts"], "day": r["day"], "model": r["model"], "label": model_label(r["model"]),
            "peak": bool(r["peak"]), "input": r["input_tokens"], "cache": r["cache_tokens"],
            "output": r["output_tokens"], "reasoning": r["reasoning_tokens"], "cost": float(money(r["cost"])),
            "session_id": r["session_id"],
        }
        for r in ledger().execute(sql, args)
    ]


EVENT_KEEP = 30


def push_event(kind: str, payload: dict) -> int:
    """把要給 Desktop 的事件（本輪消耗、提問／授權）存進帳本，回傳遞增的 seq。"""
    conn = ledger()
    with _write_tx(conn):
        row = conn.execute("SELECT v FROM kv WHERE k='events'").fetchone()
        events = json.loads(row["v"]) if row else []
        seq = (events[-1]["seq"] if events else 0) + 1
        events = (events + [{"seq": seq, "type": kind, "ts": int(time.time()), "payload": payload}])[-EVENT_KEEP:]
        conn.execute(
            "INSERT INTO kv (k, v) VALUES ('events', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            (json.dumps(events, ensure_ascii=False),),
        )
    return seq


def events_after(after: int) -> dict:
    row = ledger().execute("SELECT v FROM kv WHERE k='events'").fetchone()
    events = json.loads(row["v"]) if row else []
    return {"seq": events[-1]["seq"] if events else 0, "events": [e for e in events if e["seq"] > after]}


def peak_status(ts: Optional[float] = None) -> dict:
    now = int(time.time() if ts is None else ts)
    return {"peak": is_peak(now), "next_change": next_peak_change(now), "now": now}


def format_money(x: Optional[float], currency: str = "CNY") -> str:
    if x is None:
        return "—"
    digits = 4 if 0 < abs(x) < 0.01 else 2
    return f"{SYMBOLS.get(currency, currency + ' ')}{x:,.{digits}f}"
