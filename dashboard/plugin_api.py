"""DeepSeek 小鯨魚 — 後端路由，掛在 ``/api/plugins/deepseek-whale/``。

    GET /state                 餘額 + 今日 / 近 7 天用量 + 峰谷狀態 + 設定（Desktop 輪詢這一個）
    GET /pulse?after=          seq 之後的事件（本輪消耗、提問／授權；廣播的備援）
    GET /days?limit=           逐日彙總
    GET /records?day=&q=       逐條明細（可按日期、模型名搜尋）
    GET /whale                 小鯨魚圖示（data URL）
    GET /assets                RUA 用的 DS 娘、摸頭動圖與按壓音效（data URL）
"""

from __future__ import annotations

import base64
import importlib.util
import os
import sys
from pathlib import Path

from fastapi import APIRouter, HTTPException

router = APIRouter()

_ROOT = Path(__file__).resolve().parent.parent
_CORE_MODULE = "hermes_plugin_deepseek_whale_core"
_DEFAULTS = {
    "refresh_seconds": 60,
    "low_balance_warn": 0,
    "daily_budget": 0,
    "turn_cost_bubble": True,
    "turn_cost_seconds": 8,
    "peak_style": "default",
    "press_sound": "duck",
    "press_volume": 0.6,
    "currency": "auto",
}


def _core():
    """以路徑載入同套件的 whale_core.py（host 用 spec_from_file_location 載入本檔，沒有套件可相對匯入）。"""
    mod = sys.modules.get(_CORE_MODULE)
    if mod is None:
        spec = importlib.util.spec_from_file_location(_CORE_MODULE, _ROOT / "whale_core.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[_CORE_MODULE] = mod
        spec.loader.exec_module(mod)
    return mod


def _settings() -> dict:
    try:
        from hermes_cli.config import load_config_readonly

        cfg = load_config_readonly() or {}
        raw = (((cfg.get("plugins") or {}).get("entries") or {}).get("deepseek-whale") or {}).get("settings") or {}
    except Exception:
        raw = {}
    out = dict(_DEFAULTS)
    out.update({k: v for k, v in raw.items() if k in _DEFAULTS and v is not None})
    out["refresh_seconds"] = max(15, int(out["refresh_seconds"] or 60))
    out["turn_cost_seconds"] = min(30, max(1, int(out["turn_cost_seconds"] or 8)))
    out["press_volume"] = min(1.0, max(0.0, float(out["press_volume"])))
    return out


def _api_key():
    try:
        from agent.secret_scope import get_secret

        return get_secret("DEEPSEEK_API_KEY")
    except Exception:
        return os.environ.get("DEEPSEEK_API_KEY")


@router.get("/state")
def state(force: bool = False):
    core = _core()
    bal = core.fetch_balance(_api_key(), force=force)
    if bal.get("ok"):
        core.observe_balance(bal)
    bal = {k: v for k, v in bal.items() if k != "account_tag"}
    return {
        "balance": bal,
        "usage": core.usage_summary(7),
        "peak": core.peak_status(),
        "settings": _settings(),
    }


@router.get("/pulse")
def pulse(after: int = 0):
    """帳本裡 seq > after 的事件（本輪消耗、提問／授權）。廣播的備援：Desktop 每幾秒輪詢一次。"""
    return _core().events_after(max(0, after))


@router.get("/days")
def days(limit: int = 90):
    return {"days": _core().list_days(max(1, min(limit, 365)))}


@router.get("/records")
def records(day: str = "", q: str = "", limit: int = 500):
    return {"records": _core().list_records(day=day, query=q, limit=max(1, min(limit, 2000)))}


_ASSETS = {
    "whale": ("whale.png", "image/png"),
    "dsniang": ("dsniang.png", "image/png"),
    "rua": ("rua.gif", "image/gif"),
    "petpet": ("petpet.gif", "image/gif"),
    "money1": ("money1.gif", "image/gif"),
    "ask": ("ask.wav", "audio/wav"),
    "approve": ("approve.wav", "audio/wav"),
    "duck-press": ("Ya1.mp3", "audio/mpeg"),
    "duck-release": ("Ya2.mp3", "audio/mpeg"),
    "fx1-press": ("D1.mp3", "audio/mpeg"),
    "fx1-release": ("D2.mp3", "audio/mpeg"),
}
_asset_cache: dict = {}


def _asset_url(name: str) -> str:
    if name not in _asset_cache:
        filename, mime = _ASSETS[name]
        data = (_ROOT / "assets" / filename).read_bytes()
        _asset_cache[name] = f"data:{mime};base64," + base64.b64encode(data).decode()
    return _asset_cache[name]


@router.get("/whale")
def whale():
    return {"url": _asset_url("whale")}


_LAZY_ASSETS = {"money1", "ask", "approve"}  # 大檔（動圖 2.7MB、提示音各 300KB）用到才載入


@router.get("/assets")
def assets():
    """RUA 小鯨魚用的常用素材（data URL）；Desktop 端載入一次後快取。"""
    return {name: _asset_url(name) for name in _ASSETS if name not in _LAZY_ASSETS}


@router.get("/asset")
def asset(name: str):
    if name not in _ASSETS:
        raise HTTPException(status_code=404, detail="unknown asset")
    return {"name": name, "url": _asset_url(name)}
