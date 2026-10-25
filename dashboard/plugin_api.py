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
import hashlib
import importlib.util
import logging
import os
import sys
import time
import urllib.request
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


# 圖片與音效是原作者的素材，不在 MIT 授權範圍內（見原倉庫 PROVENANCE.md），所以本倉庫不附帶。
# 第一次用到時從原作者的公開倉庫（鎖定 commit）下載到本機快取，並核對 SHA-256。
UPSTREAM = "https://raw.githubusercontent.com/MeteorNOX/DeepSeek-Balance-Whale-Widget/5247dd6813d6e4430728f39ccc63d43cda046022/"
# 名稱 → (本機檔名, 原倉庫路徑, MIME, SHA-256)
_ASSETS = {
    "whale": ("whale.png", "icon.png", "image/png", "d2d6f7bda2ea71f2297f70659724d1024fd9308e93261c2e31fefe2d523435b8"),
    "dsniang": ("dsniang.png", "assets/DSniang1.png", "image/png", "dcc456613dbb1102a4b7ef636a8b622371e33b763489d6249c434fb54248ba5c"),
    "rua": ("rua.gif", "assets/rua.gif", "image/gif", "0b9dd76db4ea86ce3d3b07a56054ad33f25f6eb7a320472a4810859f183fc332"),
    "petpet": ("petpet.gif", "assets/bubble-petpet.gif", "image/gif", "0b9dd76db4ea86ce3d3b07a56054ad33f25f6eb7a320472a4810859f183fc332"),
    "money1": ("money1.gif", "assets/bubble-money1.gif", "image/gif", "d3c8df0f63f840292c68596b5e3f3e8ceb70c4fa612581737a9b0e3c653bdc8c"),
    "ask": ("ask.wav", "assets/ask-default.wav", "audio/wav", "bef94817b67de4af7bd2edf65c74258d1ead7d538477459755e9855523923b1f"),
    "approve": ("approve.wav", "assets/approve-default.wav", "audio/wav", "b46fbb0e63b0808755cf8cbeebd1a1dd56574fc0d8eca5df9c22003304800f36"),
    "duck-press": ("Ya1.mp3", "assets/Ya1.mp3", "audio/mpeg", "0ad8f934ae5fa3cbd42745e086a56aa6532766618c6a620b860a795bdc7689f9"),
    "duck-release": ("Ya2.mp3", "assets/Ya2.mp3", "audio/mpeg", "1a8998077e5e306c3088bb442ce36617261dd58200754f457469a520801c565b"),
    "fx1-press": ("D1.mp3", "assets/D1.mp3", "audio/mpeg", "626c0fb5dbfb2529331b98b80fa29961efbcbef6a454b36328481b61d8a0c7be"),
    "fx1-release": ("D2.mp3", "assets/D2.mp3", "audio/mpeg", "8327a07da3ec17f42ec6dddec8f6e2862055c7bfa5e15e3908442c517fd0f22d"),
}
_asset_cache: dict = {}
_asset_failed: dict = {}  # 名稱 → 上次下載失敗的時間；10 分鐘內不重試，避免每次輪詢都卡在網路上
_RETRY_S = 600


def _cache_dir() -> Path:
    try:
        from plugins.plugin_storage import plugin_data_dir

        d = plugin_data_dir("deepseek-whale") / "assets"
    except ImportError:
        d = _ROOT / ".asset-cache"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _asset_bytes(name: str):
    """依序找：插件資料夾裡的 assets/（自己放的）→ 下載快取 → 從原倉庫下載並核對雜湊。找不到回 None。"""
    filename, upstream_path, _mime, digest = _ASSETS[name]
    for path in (_ROOT / "assets" / filename, _cache_dir() / filename):
        if path.is_file():
            return path.read_bytes()
    if time.time() - _asset_failed.get(name, 0) < _RETRY_S:
        return None
    try:
        req = urllib.request.Request(UPSTREAM + upstream_path, headers={"User-Agent": "hermes-deepseek-whale"})
        with urllib.request.urlopen(req, timeout=20) as res:
            data = res.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{upstream_path} 的 SHA-256 不符，不使用")
        (_cache_dir() / filename).write_bytes(data)
        return data
    except Exception:
        _asset_failed[name] = time.time()
        logging.getLogger(__name__).warning("deepseek-whale: 下載素材 %s 失敗", name, exc_info=True)
        return None


def _asset_url(name: str):
    if name not in _asset_cache:
        data = _asset_bytes(name)
        if data is None:
            return None  # 沒網路或下載失敗：Desktop 端改顯示 🐋、不播音效
        _asset_cache[name] = f"data:{_ASSETS[name][2]};base64," + base64.b64encode(data).decode()
    return _asset_cache[name]


@router.get("/whale")
def whale():
    return {"url": _asset_url("whale")}


_LAZY_ASSETS = {"money1", "ask", "approve"}  # 大檔（動圖 2.7MB、提示音各 300KB）用到才載入


@router.get("/assets")
def assets():
    """RUA 小鯨魚用的常用素材（data URL）；Desktop 端載入一次後快取。取不到的不列出。"""
    out = {}
    for name in _ASSETS:
        if name not in _LAZY_ASSETS and (url := _asset_url(name)):
            out[name] = url
    return out


@router.get("/asset")
def asset(name: str):
    url = _asset_url(name) if name in _ASSETS else None
    if not url:
        raise HTTPException(status_code=404, detail="asset unavailable")
    return {"name": name, "url": url}
