"""DeepSeek 小鯨魚記帳 — Hermes Agent 插件（agent 端）。

- ``post_api_request`` hook：每次打到 DeepSeek 的請求按真實 usage 換算金額寫進帳本
- ``post_llm_call`` hook：一輪結束時把本輪消耗推給 Desktop 端（小鯨魚泡泡）
- ``deepseek_balance`` 工具：讓模型查餘額 / 今日已用
- ``/whale`` 斜線指令：在任何對話（CLI、Telegram…）裡看餘額與用量
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime

from . import whale_core as core

logger = logging.getLogger(__name__)

_turns: dict[str, dict] = {}
_turns_lock = threading.Lock()


def _api_key():
    try:
        from agent.secret_scope import get_secret

        return get_secret("DEEPSEEK_API_KEY")
    except Exception:  # 沒有 scope（多工 gateway 外）時不要讓 hook 爆掉
        import os

        return os.environ.get("DEEPSEEK_API_KEY")


_broadcast_warned = False


def _broadcast(event: str, payload: dict, *, durable: bool = False) -> None:
    """推給 Desktop。durable=True 的事件同時寫進帳本（帶 seq）：插件跑在隔離 process、
    廣播到不了 Desktop 時，Desktop 端的 /pulse 輪詢會把它補上，兩條路用 seq 去重。"""
    global _broadcast_warned
    if durable:
        try:
            payload = {**payload, "seq": core.push_event(event, payload)}
        except Exception:
            logger.warning("deepseek-whale: 事件寫入帳本失敗（%s）", event, exc_info=True)
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event

        broadcast_plugin_event(core.PLUGIN_ID, event, payload)
    except Exception:
        if not _broadcast_warned:
            _broadcast_warned = True
            logger.warning("deepseek-whale: 廣播 %s 失敗，改由 Desktop 輪詢補上", event, exc_info=True)


_session_dbs: dict = {}  # HERMES_HOME → 唯讀 SessionDB（只給舊版 Hermes 用；不能跨 profile 共用）


def _session_title(session_id: str) -> str:
    """hook 給的是存檔用的 session id；Desktop 端的 session.title 要的是執行中的 id，
    所以在這裡直接讀標題。讀不到就回空字串，Desktop 端再退回「當前對話」。"""
    if not session_id:
        return ""
    try:
        # Hermes 1.0 起：官方的儲存介面（目前 profile 的共用連線）。
        # 1.0 的 SessionDB 已移除 get_session_title，而且 SessionDB 本身標為淘汰。
        from persistence_assembly import open_persistence, profile_scope

        return open_persistence(profile_scope()).sessions.get_title(session_id) or ""
    except ImportError:
        pass  # 舊版 Hermes（0.2x）沒有 persistence_assembly，往下用 SessionDB
    except Exception:
        logger.debug("deepseek-whale: 讀對話標題失敗", exc_info=True)
        return ""
    try:
        from hermes_constants import get_hermes_home

        home = get_hermes_home()
        db = _session_dbs.get(str(home))
        if db is None:
            from hermes_state import SessionDB

            db_path = home / "state.db"
            if not db_path.exists():
                return ""
            db = _session_dbs[str(home)] = SessionDB(db_path=db_path, read_only=True)
        return db.get_session_title(session_id) or ""
    except Exception:
        logger.debug("deepseek-whale: 讀對話標題失敗", exc_info=True)
        return ""


def _on_post_api_request(
    provider="", base_url="", model="", response_model=None, usage=None, session_id="", turn_id="", **kwargs
):
    if not usage or not core.is_deepseek(provider, base_url, response_model or model):
        return
    m = response_model or model or ""
    try:
        rec = core.record_usage(m, usage, session_id=session_id, turn_id=str(turn_id or ""))
    except Exception:
        logger.warning("deepseek-whale: 記帳失敗", exc_info=True)
        return
    tid = str(turn_id or "")
    with _turns_lock:
        agg = _turns.get(session_id)
        if agg is None or (tid and agg.get("turn_id") and agg["turn_id"] != tid):
            # 上一輪中途出錯、兩個結算 hook 都沒觸發時會殘留在這裡；換輪就重來，不併進新一輪
            agg = _turns[session_id] = {"turn_id": tid, "cost": 0.0, "tokens": 0, "requests": 0, "by_model": {}}
        agg["cost"] += rec["cost"]
        agg["tokens"] += rec["tokens"]
        agg["requests"] += 1
        agg["by_model"][m] = agg["by_model"].get(m, 0.0) + rec["cost"]
        agg["peak"] = rec["peak"]
    _broadcast("usage.recorded", {"session_id": session_id, **rec})


def _on_post_auxiliary_call(
    provider="", base_url="", model="", response_model=None, usage=None, session_id="", turn_id="", error=None,
    aux_task="", **kwargs
):
    """標題生成、上下文壓縮、視覺等輔助 LLM 呼叫不走 post_api_request，要另外記帳，
    否則「今日已用」會比 DeepSeek 實際扣的少。失敗的嘗試沒有 usage，直接跳過。"""
    if error or not usage or not core.is_deepseek(provider, base_url, response_model or model):
        return
    m = response_model or model or ""
    try:
        rec = core.record_usage(m, usage, session_id=session_id, turn_id=f"aux:{aux_task}" if aux_task else "aux")
    except Exception:
        logger.warning("deepseek-whale: 輔助呼叫記帳失敗", exc_info=True)
        return
    _broadcast("usage.recorded", {"session_id": session_id, "aux_task": aux_task, **rec})


def _flush_turn(session_id: str, completed: bool = True) -> None:
    with _turns_lock:
        agg = _turns.pop(session_id, None)
    if agg and agg["requests"]:
        _broadcast("turn.cost", {"session_id": session_id, "completed": completed, **agg}, durable=True)


def _on_post_llm_call(session_id="", **kwargs):
    _flush_turn(session_id)


def _on_session_end(session_id="", completed=True, **kwargs):
    # 中斷 / 失敗的輪次不會觸發 post_llm_call，這裡補推一次
    _flush_turn(session_id, bool(completed))


# Agent 卡住等人（提問 clarify、危險指令授權 approval、sudo 密碼）時提醒 Desktop 的小鯨魚。
# 這對 hook 在新舊兩套 gateway 協定下都會觸發；payload 不含使用者輸入，prompt 已強制遮罩。
def _on_human_input_request(kind="", request_id="", session_id="", prompt="", **kwargs):
    if kind not in ("clarify", "approval", "sudo"):
        return
    logger.info("deepseek-whale: wait.request kind=%s request_id=%s session=%s", kind, request_id, session_id)
    _broadcast(
        "wait.request",
        {
            "kind": "ask" if kind == "clarify" else "approval",
            "request_id": request_id,
            "session_id": session_id or "",
            "session_title": _session_title(session_id),
            "prompt": (prompt or "")[:200],
        },
        durable=True,
    )


def _on_human_input_resolved(request_id="", outcome="", **kwargs):
    logger.info("deepseek-whale: wait.resolved request_id=%s outcome=%s", request_id, outcome)
    _broadcast("wait.resolved", {"request_id": request_id, "outcome": outcome}, durable=True)


def _summary_text() -> str:
    bal = core.fetch_balance(_api_key())
    if bal.get("ok"):
        core.observe_balance(bal)
    s = core.usage_summary(7)
    t = s["today"]
    cur = s["currency"]
    fm = lambda x: core.format_money(x, cur)  # noqa: E731
    peak = core.peak_status()
    nxt = datetime.fromtimestamp(peak["next_change"], core.BJ).strftime("%m-%d %H:%M") if peak["next_change"] else "—"
    lines = []
    if bal.get("ok"):
        lines.append(
            f"🐋 餘額 {core.format_money(bal['total'], bal['currency'])}"
            f"（充值 {core.format_money(bal['topped_up'], bal['currency'])} · 贈金 {core.format_money(bal['granted'], bal['currency'])}）"
        )
    else:
        lines.append(f"🐋 餘額查詢失敗：{bal.get('error')}")
    lines.append(f"📊 今日已用 {fm(t['cost'])}（{t['requests']} 次請求 · {t['tokens']:,} tokens）")
    if t.get("observed_spent") is not None:
        lines.append(f"   餘額觀測消費 {fm(t['observed_spent'])}")
    for m in t["by_model"][:5]:
        lines.append(f"   · {m['label']}: {fm(m['cost'])}")
    week = sum(d["cost"] for d in s["series"])
    lines.append(f"🗓️ 近 7 天 {fm(week)}")
    lines.append(f"{'⛰️ 高峰' if peak['peak'] else '🌙 空閒'}時段，{nxt} 切換")
    return "\n".join(lines)


def _handle_whale(raw_args: str = "", **kwargs) -> str:
    arg = (raw_args or "").strip().lower()
    try:
        if arg in ("", "status", "balance", "today"):
            return _summary_text()
        if arg in ("week", "days"):
            cur = core.ensure_ledger_currency()
            return "\n".join(
                f"{d['day']}  {core.format_money(d['cost'], cur)}  {d['tokens']:,} tokens" for d in core.list_days(14)
            ) or "還沒有記錄"
        if arg == "peak":
            p = core.peak_status()
            nxt = datetime.fromtimestamp(p["next_change"], core.BJ).strftime("%Y-%m-%d %H:%M")
            return f"目前{'高峰' if p['peak'] else '空閒'}時段（北京時間），下次切換：{nxt}"
        return "用法：/whale [status|week|peak]"
    except Exception as err:
        logger.warning("deepseek-whale /whale failed", exc_info=True)
        return f"小鯨魚出錯了：{err}"


_TOOL_SCHEMA = {
    "name": "deepseek_balance",
    "description": (
        "查詢使用者 DeepSeek API 帳戶餘額（總額 / 充值 / 贈金）、今日與近 7 天在 Hermes 中的"
        "DeepSeek 用量花費，以及目前是否為高峰計價時段。使用者問到 DeepSeek 餘額、花了多少錢、"
        "峰谷時段時呼叫。"
    ),
    "parameters": {"type": "object", "properties": {}, "required": []},
}


def _tool_balance(args=None, **kwargs) -> str:
    try:
        bal = core.fetch_balance(_api_key())
        if bal.get("ok"):
            core.observe_balance(bal)
        bal = {k: v for k, v in bal.items() if k != "account_tag"}  # 由 API key 算出的識別碼，不必交給模型
        return json.dumps(
            {"balance": bal, "usage": core.usage_summary(7), "peak": core.peak_status()}, ensure_ascii=False
        )
    except Exception as err:
        return json.dumps({"error": str(err)}, ensure_ascii=False)


def register(ctx) -> None:
    ctx.register_tool(
        name="deepseek_balance",
        toolset="deepseek-whale",
        schema=_TOOL_SCHEMA,
        handler=_tool_balance,
    )
    ctx.register_hook("post_api_request", _on_post_api_request)
    ctx.register_hook("post_auxiliary_call", _on_post_auxiliary_call)
    ctx.register_hook("post_llm_call", _on_post_llm_call)
    ctx.register_hook("on_session_end", _on_session_end)
    ctx.register_hook("on_human_input_request", _on_human_input_request)
    ctx.register_hook("on_human_input_resolved", _on_human_input_resolved)
    ctx.register_command(
        "whale",
        handler=_handle_whale,
        description="DeepSeek 餘額 / 今日用量 / 峰谷時段",
        args_hint="[status|week|peak]",
    )
