# DeepSeek 小鯨魚記帳（Hermes Agent 插件）

> ⚠️ **免責聲明**：本專案**全程由 AI（Claude）製作**，作者沒有逐行審查程式碼。
> 按現狀提供（as-is），不保證正確、不負任何責任，使用風險自負。
> 記帳金額是依官方價目表估算的，**以 DeepSeek 平台帳單為準**。

把 MeteorNOX 的 [DSH 小鯨魚記帳掛件](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) 移植成
[Hermes Agent](https://github.com/NousResearch/hermes-agent) 的**一體式插件**：
agent 端（Python hook／工具／斜線指令）＋ 後端路由（`dashboard/plugin_api.py`）＋ Hermes Desktop 端（`desktop/plugin.js`）。

原版的設計、台詞、泡泡系統與 DS 娘都來自原作者，這裡只是搬到 Hermes 上。感謝 MeteorNOX 🐋

## 功能

| 功能 | 在哪裡 |
|---|---|
| 🐋 浮動 DS 娘：浮在 Hermes 視窗上，可拖曳、貼邊吸附（四邊範圍可自訂）、貼左翻轉、按壓 Q 彈與音效；按住頭來回摸會一直彈 | 整個視窗；右鍵或 ⋯ 開外觀選單 |
| 💬 泡泡系統：點擊序列（首次點擊泡＋再次點擊隊列）、並列 A/B 加權、12 種模組（文本、超連結、隨機語句、圖片、隨機圖片、總餘額、贈金、充值餘額、今日已用、峰谷時段、時段倒數、對話名）、逐模組樣式、15 種跑馬燈、模組庫、泡泡圖庫 | 側欄「小鯨魚記帳」→「編輯泡泡」 |
| 💰 DeepSeek 餘額（總額／充值／贈金），預設 60 秒刷新，暫時性錯誤沿用上次值 | 狀態列右側小鯨魚 |
| 📊 今日已用：每次 API 請求（含標題生成、壓縮等輔助呼叫）按真實 usage × 官方價目表換算 | 狀態列、記錄頁、`/whale` |
| 🧾 餘額觀測消費：餘額下降累計為消費、上升另記為到帳（含 Hermes 以外的用量） | 記錄頁 |
| ⏱️ 每輪消耗泡泡：一輪結束後 DS 娘報本輪花費 | DS 娘 |
| ⏳ 提問／授權提示：Agent 等你回答或批准時，DS 娘冒泡顯示對話名並響一聲 | DS 娘；右鍵選單有「測試提醒」 |
| ⛰️ 峰谷定價：北京時間工作日 9–12、14–18 高峰（= UTC 01–04、06–10），週末與中國法定節假日全天空閒 | 狀態列、泡泡、記錄頁 |
| 🎭 多角色圖庫：上傳角色圖（GIF 保留動畫）、改名、刪除，隨時切回預設 DS 娘 | DS 娘右鍵 → 角色 |
| 📒 用量記錄頁：今日／近 7 天模型占比、7 天長條圖、逐日明細、搜尋 | 側欄「小鯨魚記帳」 |
| 🔔 餘額預警、今日預算（每天各提醒一次） | Settings → 外掛程式 → deepseek-whale |
| 🤖 `deepseek_balance` 工具、⌨️ `/whale [status\|week\|peak]` 指令 | 任何對話、所有平台 |

## 安裝

需要 Hermes Agent ≥ 0.21 與 Hermes Desktop。

1. 把這個倉庫放到 `$HERMES_HOME/plugins/deepseek-whale/`（資料夾名稱必須是 `deepseek-whale`）：

   ```bash
   git clone https://github.com/TCK0423/hermes-deepseek-whale.git "$HERMES_HOME/plugins/deepseek-whale"
   ```

2. 啟用 Python 端（記帳 hook、後端路由）：

   ```bash
   hermes plugins enable deepseek-whale
   ```

3. 重新啟動 gateway（後端路由只在啟動時掛載）：

   ```bash
   hermes gateway restart
   ```

4. Hermes Desktop：**Capabilities → Plugins** 點開「DeepSeek 小鯨魚」，把「桌面」開關打開（Desktop 端預設關閉）。

餘額查詢使用 `DEEPSEEK_API_KEY`（和 Hermes 的 DeepSeek provider 共用），也可以在插件設定頁填寫。

**幣別**：預設 `auto`，跟著 DeepSeek 餘額介面回傳的幣別走（國際版帳戶是 USD，顯示 `$` 並用美元價目表計算）；也可以在設定頁強制 USD／CNY。幣別一變，帳本會用新價目表把保留中的記錄重算一次。

## 注意事項

- **浮動 DS 娘不在官方支援範圍內**：她掛在狀態列的常駐槽位裡，用 `position: fixed` 浮出來。這不符合 Hermes 官方插件目錄「插件不得浮在視窗上」的審核規則，所以本插件**不會上架官方目錄**；Hermes 更新若改了狀態列結構，她可能會消失或跑位。
- **節假日表要每年更新**：峰谷判定用到中國法定節假日，目前只內建 2026 年。每年 11 月國務院公布次年安排後，要補進 `whale_core.py` 的 `HOLIDAY_VALLEY`。
- **價目表**：人民幣價取自原版（2026-09-19 複核），美元價取自 DeepSeek 官網（2026-10-24）。DeepSeek 調價時要改 `whale_core.py` 的 `CNY_*`／`USD_*`。
- 帳本在 `$HERMES_HOME/plugin-data/deepseek-whale/ledger.db`：逐筆明細保留 90 天或 2 萬筆，逐日彙總保留 365 天。

## 檔案結構

```text
deepseek-whale/
├── plugin.yaml              # manifest：工具、hook、設定表單（config_schema）
├── __init__.py              # agent 端：記帳 hook、提問／授權提醒、deepseek_balance 工具、/whale 指令
├── whale_core.py            # 定價、峰谷／節假日、幣別、餘額查詢、SQLite 帳本（兩端共用）
├── dashboard/
│   ├── manifest.json
│   └── plugin_api.py        # /api/plugins/deepseek-whale/{state,pulse,days,records,assets,asset}
├── desktop/plugin.js        # 浮動 DS 娘、泡泡系統與編輯器、狀態列、記錄頁
└── assets/                  # 圖片與音效（授權見下方）
```

## 與原版的差異

- 保留：浮動挂件、拖曳吸附、翻轉、Q 彈、按壓音效、思考泡泡、點擊序列、模組化泡泡、摸頭動圖、自訂角色、提問／授權提示
- 改動：泡泡排版用「↑↓ + 並排組號」取代原版的拖曳排版；泡泡不換行，太長就整體縮小
- 未移植：任務結束音與自訂音效組、34 家廠商餘額、Codex 會話統計、餘額校正

## 授權

- **程式碼**：MIT（見 [`LICENSE`](LICENSE)）。移植自 MeteorNOX 的原版（同為 MIT），保留原作者的版權聲明。
- **圖片與音效（DS 娘、摸頭動圖、按壓音效、提示音等）**：屬於原作者，**不在 MIT 範圍內**
  （見原倉庫的 [PROVENANCE.md](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget/blob/main/PROVENANCE.md)），
  所以**本倉庫不附帶**。插件第一次用到時，會從原作者的公開倉庫（鎖定特定 commit）下載到本機的
  `$HERMES_HOME/plugin-data/deepseek-whale/assets/`，並核對 SHA-256。沒有網路時 DS 娘會顯示成 🐋、不播音效，其他功能照常。
  也可以自己把圖片、音效放進插件資料夾的 `assets/`（檔名見 `dashboard/plugin_api.py` 的 `_ASSETS`），會優先使用。
