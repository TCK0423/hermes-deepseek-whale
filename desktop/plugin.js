// DeepSeek 小鯨魚記帳 — Hermes Desktop 端。
// 移植自 DSH 小鯨魚記帳掛件（MeteorNOX/DeepSeek-Balance-Whale-Widget, MIT）。
// 磁碟插件不經編譯：不能寫 JSX，只能匯入 @hermes/plugin-sdk / react / react/jsx-runtime。
import {
  Button,
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  SearchField,
  atom,
  host,
  useValue
} from '@hermes/plugin-sdk'
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

const ID = 'deepseek-whale'
const ROUTE = '/deepseek-whale'
const EV = name => `plugin.${ID}.${name}`

// ===== 共用狀態 =====
const $state = atom(null) // /state 回應
const $error = atom(null)
const $whale = atom(null) // 小鯨魚圖示 data URL
const $assets = atom(null) // RUA 素材：dsniang / rua / *-press / *-release（data URL）
const $bubbleReq = atom(null) // 外部（每輪消耗、預警、餘額變化）要浮動挂件冒的泡泡
const $prefs = atom(null) // 浮動挂件外觀（ctx.storage 持久化）
let storageRef = null
const $roles = atom([]) // 自訂角色 [{ id, name, url }]（原版「自訂角色」圖庫，可隨時切回預設）

function roleImg(prefs, roles, assets) {
  const r = prefs && roles.find(x => x.id === prefs.character)
  return (r && r.url) || (assets && assets.dsniang)
}
function saveRoles(next) {
  try {
    if (storageRef) storageRef.set('roles', next)
    $roles.set(next)
    return true
  } catch {
    host.notify({ kind: 'error', message: '角色圖太大，存不下來了，先刪掉幾個吧' })
    return false
  }
}
// 讀圖：GIF（1.5MB 內）保留動畫原檔，其餘縮到 maxPx 內轉 PNG，避免 localStorage 塞爆
function readImageFile(file, maxPx, done) {
  const reader = new FileReader()
  reader.onload = () => {
    if (file.type === 'image/gif' && file.size <= 1.5e6) return done(reader.result)
    const img = new Image()
    img.onload = () => {
      const k = Math.min(1, maxPx / Math.max(img.width, img.height))
      const c = document.createElement('canvas')
      c.width = Math.round(img.width * k)
      c.height = Math.round(img.height * k)
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
      done(c.toDataURL('image/png'))
    }
    img.src = reader.result
  }
  reader.readAsDataURL(file)
}

const PREF_DEFAULTS = {
  visible: true,
  scale: 1,
  bubbleScale: 1.3, // 泡泡相對挂件的大小
  opacity: 1,
  bubbleOn: true,
  snapOn: true,
  flipOnLeft: true,
  character: 'dsniang', // 'dsniang' | 'custom'
  bubbleItems: null, // null = 原版出廠序列
  eventBubbles: null, // { turn, low, budget }，null = 原版預設
  advanceOnTap: false,
  waitAsk: true, // 提問提示
  waitApproval: true, // 授權提示
  waitSound: true, // 提問／授權時響一聲
  snapZones: null, // null = SNAP_DEFAULTS
  pos: null // { left, top, h: 'l'|'r'|null, v: 't'|'b'|null }
}
let quotaWarned = 0
function setPrefs(patch) {
  const next = { ...($prefs.get() || PREF_DEFAULTS), ...patch }
  $prefs.set(next)
  try {
    if (storageRef) storageRef.set('widget', next)
    return true
  } catch {
    // 角色圖／泡泡圖庫把儲存空間塞滿了：這次改動只在本次開啟有效，提醒一下（30 秒內只提醒一次）
    if (Date.now() - quotaWarned > 30000) {
      quotaWarned = Date.now()
      host.notify({ kind: 'error', message: '小鯨魚的儲存空間滿了，設定沒存進去；先刪掉幾張角色圖或泡泡圖吧' })
    }
    return false
  }
}

// 金額符號跟著帳本幣別（後端 usage.currency：USD = $，CNY = ¥），每次拿到 /state 就更新
const CUR_SYMBOLS = { USD: '$', CNY: '¥' }
let curSym = '¥'
const symOf = cur => CUR_SYMBOLS[cur] || (cur ? `${cur} ` : '¥')
const cny = x => (x === null || x === undefined || !Number.isFinite(Number(x)) ? '—' : `${curSym}${Number(x).toFixed(2)}`)
const cnyFine = x =>
  x === null || x === undefined ? '—' : `${curSym}${Number(x) > 0 && Number(x) < 0.01 ? Number(x).toFixed(4) : Number(x).toFixed(2)}`
const tok = n => (Number(n) >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : Number(n) >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n || 0))

const PEAK_TEXT = {
  default: ['高峰', '空閒'],
  liangwen: ['梁文峰', '梁文谷'],
  simple: ['峰', '谷']
}
function peakText(peak, style) {
  const [p, v] = PEAK_TEXT[style] || PEAK_TEXT.default
  return peak ? p : v
}
function countdown(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—'
  const d = Math.floor(sec / 86400)
  const hh = Math.floor((sec % 86400) / 3600)
  const mm = Math.floor((sec % 3600) / 60)
  const ss = Math.floor(sec % 60)
  if (d) return `${d}天${hh}小時`
  if (hh) return `${hh}小時${mm}分`
  return `${mm}分${String(ss).padStart(2, '0')}秒`
}
function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

const muted = { color: 'var(--ui-text-tertiary)' }
const card = {
  border: '1px solid var(--ui-stroke-secondary)',
  borderRadius: 10,
  padding: '12px 14px',
  background: 'var(--ui-bg-elevated)'
}

// ===== 狀態列 =====
function ChipLabel() {
  const s = useValue($state)
  const err = useValue($error)
  if (!s) return h('span', { style: muted }, err ? '小鯨魚離線' : '🐋 …')
  const b = s.balance
  const low = b.ok && s.settings.low_balance_warn > 0 && b.total < s.settings.low_balance_warn
  return h(
    'span',
    { style: { display: 'inline-flex', gap: 6, alignItems: 'center', color: low ? 'var(--ui-red)' : undefined } },
    h('span', null, b.ok ? cny(b.total) : '餘額 —'),
    h('span', { style: muted }, `今日 ${cny(s.usage.today.cost)}`),
    h(
      'span',
      { style: { color: s.peak.peak ? 'var(--ui-orange)' : 'var(--ui-green)' } },
      peakText(s.peak.peak, s.settings.peak_style)
    )
  )
}

function WhaleIcon({ size = 14 }) {
  const url = useValue($whale)
  if (!url) return h('span', { style: { fontSize: size - 2 } }, '🐋')
  return h('img', { src: url, alt: '', width: size, height: size, style: { borderRadius: 3, objectFit: 'contain' } })
}

// ===== RUA 小鯨魚（原版的按壓 Q 彈 + 音效 + 摸頭）=====
// 音效走 Web Audio：素材一到就解碼成 AudioBuffer，之後每下都是零延遲、可重疊播放。
// （之前每下 new Audio(dataURL) 都要重新解碼 base64，連點時聲音會慢半拍。）
let audioCtx = null
const audioBuffers = {}
const audioPending = {}
function decodeSound(key, dataUrl) {
  if (audioBuffers[key] || audioPending[key] || !dataUrl) return
  try {
    audioCtx = audioCtx || new AudioContext()
    const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    audioPending[key] = audioCtx
      .decodeAudioData(bytes.buffer)
      .then(buf => (audioBuffers[key] = buf))
      .catch(() => {
        delete audioPending[key] // 解碼失敗：下次用到再重試，不要永遠不響
      })
  } catch {}
}
function preloadSounds(assets) {
  if (!assets) return
  for (const key of Object.keys(assets)) if (key.endsWith('-press') || key.endsWith('-release')) decodeSound(key, assets[key])
}
function playSound(assets, settings, kind) {
  const set = settings ? settings.press_sound : 'duck'
  if (!assets || set === 'off') return
  const key = `${set}-${kind}`
  const buf = audioBuffers[key]
  if (!buf || !audioCtx) return decodeSound(key, assets[key])
  try {
    if (audioCtx.state === 'suspended') void audioCtx.resume()
    const src = audioCtx.createBufferSource()
    const gain = audioCtx.createGain()
    gain.gain.value = settings ? settings.press_volume : 0.6
    src.buffer = buf
    src.connect(gain).connect(audioCtx.destination)
    src.start()
  } catch {}
}

// 提問／授權提示音（原版 ask-default.wav / approve-default.wav），第一次用到才向後端要
async function playAssetSound(name, volume) {
  const key = `asset:${name}`
  try {
    if (!audioBuffers[key]) {
      if (!restRef) return
      const r = await restRef(`/asset?name=${name}`)
      decodeSound(key, r.url)
      await audioPending[key]
    }
    const buf = audioBuffers[key]
    if (!buf || !audioCtx) return
    if (audioCtx.state === 'suspended') await audioCtx.resume()
    const src = audioCtx.createBufferSource()
    const gain = audioCtx.createGain()
    gain.gain.value = volume
    src.buffer = buf
    src.connect(gain).connect(audioCtx.destination)
    src.start()
  } catch {}
}

// Q 彈改用 Web Animations：每一下都從「現在的形狀」重播完整的壓扁→回彈，
// 連點再快也不會被 CSS transition 半路反轉吃掉。元素需設 transformOrigin: 50% 100%。
const SQUASH = 'scaleX(1.06) scaleY(0.86)'
function currentTransform(el) {
  const t = getComputedStyle(el).transform
  return !t || t === 'none' ? 'scale(1, 1)' : t
}
function squash(el) {
  if (!el) return
  const from = currentTransform(el)
  el.getAnimations().forEach(a => a.cancel())
  el.animate([{ transform: from }, { transform: SQUASH }], { duration: 70, easing: 'ease-out', fill: 'forwards' })
}
function rebound(el) {
  if (!el) return
  const from = currentTransform(el)
  el.getAnimations().forEach(a => a.cancel())
  el.animate(
    [
      { transform: from },
      { transform: 'scaleX(0.96) scaleY(1.07)', offset: 0.35 },
      { transform: 'scaleX(1.02) scaleY(0.97)', offset: 0.65 },
      { transform: 'scale(1, 1)' }
    ],
    { duration: 360, easing: 'ease-out' }
  )
}
function boing(el) {
  if (!el) return
  const from = currentTransform(el)
  el.getAnimations().forEach(a => a.cancel())
  el.animate(
    [
      { transform: from },
      { transform: SQUASH, offset: 0.25 },
      { transform: 'scaleX(0.96) scaleY(1.07)', offset: 0.55 },
      { transform: 'scaleX(1.02) scaleY(0.97)', offset: 0.8 },
      { transform: 'scale(1, 1)' }
    ],
    { duration: 320, easing: 'ease-out' }
  )
}
const HEAD_ZONE = 0.45 // 按在圖片上方 45% = 頭：摸頭模式（不拖曳），來回摸會一直ㄉㄨㄞ
const RUB_STEP = 22 // 摸頭每移動多少 px 彈一下
const RUB_MIN_MS = 110 // 兩下之間最短間隔
function inHead(e) {
  const r = e.currentTarget.getBoundingClientRect()
  return (e.clientY - r.top) / r.height < HEAD_ZONE
}

function RuaWhale({ size = 160, bubble = true }) {
  const assets = useValue($assets)
  const prefs = useValue($prefs) || PREF_DEFAULTS
  const roles = useValue($roles)
  const s = useValue($state)
  // 泡泡內容和浮動 DS 娘共用同一個點擊序列（「編輯泡泡」改了兩邊都生效）
  const [say, setSay] = useState(null) // null | { seq?, modules, ttl }
  const [, setTick] = useState(0)
  const bodyRef = useRef(null)
  const press = useRef(null)
  const hits = useRef([])
  const items = prefs.bubbleItems && prefs.bubbleItems.length ? prefs.bubbleItems : DEFAULT_ITEMS
  const showSeq = i => setSay({ seq: i, modules: resolveItem(items[i], `page${i}`), ttl: 5000 })
  const showRua = ttl => setSay({ modules: [{ type: 'image', imgId: 'bimg_rua', imgScale: 0.6 }], ttl })
  const nextSeq = () => (say && say.seq !== undefined && say.seq + 1 < items.length ? showSeq(say.seq + 1) : setSay(null))

  useEffect(() => preloadSounds(assets), [assets])
  useEffect(() => {
    if (!say) return
    const t = setTimeout(() => setSay(null), say.ttl)
    return () => clearTimeout(t)
  }, [say])
  useEffect(() => {
    if (!say) return
    const t = setInterval(() => setTick(x => x + 1), 1000) // 峰谷倒數
    return () => clearInterval(t)
  }, [!!say])

  const settings = s && s.settings
  const down = e => {
    if (e.button !== undefined && e.button !== 0) return
    if (e.currentTarget.setPointerCapture && e.pointerId !== undefined) e.currentTarget.setPointerCapture(e.pointerId)
    press.current = { x: e.clientX, y: e.clientY, head: e.clientY !== undefined && inHead(e), dist: 0, last: 0, boings: 0 }
    squash(bodyRef.current)
    playSound(assets, settings, 'press')
  }
  const move = e => {
    const p = press.current
    if (!p || !p.head) return
    p.dist += Math.hypot(e.clientX - p.x, e.clientY - p.y)
    p.x = e.clientX
    p.y = e.clientY
    const now = Date.now()
    if (p.dist < RUB_STEP || now - p.last < RUB_MIN_MS) return
    p.dist = 0
    p.last = now
    p.boings++
    boing(bodyRef.current)
    playSound(assets, settings, p.boings % 2 ? 'release' : 'press')
    if (bubble && p.boings >= 3) showRua(1600)
  }
  const up = () => {
    const p = press.current
    if (!p) return
    press.current = null
    rebound(bodyRef.current)
    playSound(assets, settings, 'release')
    if (!bubble || p.boings) return
    // 連續快速 RUA（2 秒內 4 下）一定給摸頭動圖
    const now = Date.now()
    hits.current = [...hits.current.filter(t => now - t < 2000), now]
    if (hits.current.length >= 4) return (hits.current = []), showRua(3200)
    if (prefs.advanceOnTap && say && say.seq !== undefined) return nextSeq()
    showSeq(0)
  }

  const img = roleImg(prefs, roles, assets)
  return h(
    'div',
    { style: { position: 'relative', width: size, height: size, flex: 'none', userSelect: 'none' } },
    bubble && say
      ? h(
          'div',
          {
            onClick: nextSeq,
            title: '點泡泡看下一句',
            // 尾巴的小泡泡 (442, 646) 對著 DS 娘的頭
            style: { position: 'absolute', left: size * 0.5 - size * 1.5 * (442 / 1026), bottom: size * 0.72, zIndex: 2, cursor: 'pointer' }
          },
          h(ThoughtBubble, { width: size * 1.5, modules: say.modules, vars: bubbleVars(s) })
        )
      : null,
    h(
      'div',
      {
        role: 'button',
        tabIndex: 0,
        title: 'RUA 一下 · 按住頭來回摸',
        ref: bodyRef,
        onPointerDown: down,
        onPointerMove: move,
        onPointerUp: up,
        onPointerCancel: () => ((press.current = null), rebound(bodyRef.current)),
        onKeyDown: e => (e.key === 'Enter' || e.key === ' ') && (down(e), setTimeout(up, 90)),
        style: { width: '100%', height: '100%', cursor: 'pointer', touchAction: 'none', transformOrigin: '50% 100%' }
      },
      img
        ? h('img', { src: img, alt: 'DeepSeek 小鯨魚', draggable: false, style: { width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' } })
        : h('div', { style: { fontSize: size * 0.6, textAlign: 'center', lineHeight: `${size}px` } }, '🐋')
    )
  )
}

function ChipMenu({ close, refresh }) {
  const s = useValue($state)
  const err = useValue($error)
  const prefs = useValue($prefs) || PREF_DEFAULTS
  const now = useNow()
  if (!s) return h('div', { style: { padding: 12, ...muted } }, err || '載入中…')
  const b = s.balance
  const left = s.peak.next_change ? s.peak.next_change - Math.floor(now / 1000) : NaN
  // 狀態列選單容器固定 w-56（224px）：這裡不能設 minWidth，數值也不換行
  const row = (k, v) =>
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
      h('span', { style: { ...muted, whiteSpace: 'nowrap' } }, k),
      h('span', { style: { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } }, v)
    )
  return h(
    'div',
    { style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 } },
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', fontWeight: 600 } }, h(RuaWhale, { size: 40, bubble: false }), 'DeepSeek 小鯨魚'),
    b.ok
      ? h(Fragment, null, row('總餘額', cny(b.total)), row('充值餘額', cny(b.topped_up)), row('贈金', cny(b.granted)))
      : row('餘額', b.error || '—'),
    row('今日已用', cnyFine(s.usage.today.cost)),
    s.usage.today.observed_spent !== null ? row('觀測消費', cnyFine(s.usage.today.observed_spent)) : null,
    row(peakText(s.peak.peak, s.settings.peak_style), `${countdown(left)}後切換`),
    h(
      'div',
      { style: { display: 'flex', gap: 6, marginTop: 6 } },
      h(Button, { size: 'sm', variant: 'outline', onClick: () => refresh(true) }, '刷新'),
      h(Button, { size: 'sm', variant: 'outline', onClick: () => setPrefs({ visible: !prefs.visible }) }, prefs.visible ? '收起' : '叫出 DS 娘'),
      h(Button, { size: 'sm', onClick: () => (close(), host.navigate(ROUTE)) }, '記錄')
    )
  )
}

// ===== 用量記錄頁 =====
function Bar({ ratio, color = 'var(--ui-accent)' }) {
  return h(
    'div',
    { style: { height: 6, borderRadius: 3, background: 'var(--ui-stroke-tertiary)', overflow: 'hidden' } },
    h('div', { style: { width: `${Math.max(0, Math.min(1, ratio)) * 100}%`, height: '100%', background: color } })
  )
}

function Stat({ label, value, sub }) {
  return h(
    'div',
    { style: { ...card, flex: '1 1 150px' } },
    h('div', { style: { ...muted, fontSize: 12 } }, label),
    h('div', { style: { fontSize: 22, fontWeight: 600, marginTop: 4, fontVariantNumeric: 'tabular-nums' } }, value),
    sub ? h('div', { style: { ...muted, fontSize: 11, marginTop: 2 } }, sub) : null
  )
}

function ModelShare({ title, items }) {
  const total = items.reduce((a, m) => a + m.cost, 0)
  return h(
    'div',
    { style: card },
    h('div', { style: { fontWeight: 600, marginBottom: 8 } }, title),
    items.length
      ? items.map(m =>
          h(
            'div',
            { key: m.model, style: { marginBottom: 8 } },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 } },
              h('span', { title: m.model }, m.label),
              h('span', { style: muted }, `${cnyFine(m.cost)} · ${tok(m.tokens)} tokens`)
            ),
            h(Bar, { ratio: total ? m.cost / total : 0 })
          )
        )
      : h('div', { style: { ...muted, fontSize: 12 } }, '還沒有記錄')
  )
}

function WeekChart({ series }) {
  const max = Math.max(0.0001, ...series.map(d => d.cost))
  return h(
    'div',
    { style: card },
    h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '近 7 天'),
    h(
      'div',
      { style: { display: 'flex', alignItems: 'flex-end', gap: 8, height: 110 } },
      series.map(d =>
        h(
          'div',
          { key: d.day, title: `${d.day} ${cnyFine(d.cost)} · ${tok(d.tokens)} tokens`, style: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, height: '100%', justifyContent: 'flex-end' } },
          h('div', { style: { fontSize: 10, ...muted } }, d.cost ? cny(d.cost) : ''),
          h('div', { style: { width: '70%', height: `${(d.cost / max) * 70}%`, minHeight: d.cost ? 2 : 0, borderRadius: 3, background: 'var(--ui-accent)' } }),
          h('div', { style: { fontSize: 10, ...muted } }, d.day.slice(5))
        )
      )
    )
  )
}

function Records({ ctx }) {
  const [days, setDays] = useState([])
  const [open, setOpen] = useState(null)
  const [rows, setRows] = useState({})
  const [q, setQ] = useState('')
  const [hits, setHits] = useState(null)
  const s = useValue($state)
  const todayCost = s ? s.usage.today.cost : 0

  useEffect(() => {
    ctx.rest('/days?limit=90').then(r => setDays(r.days || [])).catch(() => {})
  }, [todayCost])

  useEffect(() => {
    const term = q.trim()
    if (!term) return setHits(null)
    const t = setTimeout(() => {
      ctx.rest(`/records?q=${encodeURIComponent(term)}&limit=300`).then(r => setHits(r.records || [])).catch(() => setHits([]))
    }, 250)
    return () => clearTimeout(t)
  }, [q])

  const toggle = day => {
    if (open === day) return setOpen(null)
    setOpen(day)
    ctx.rest(`/records?day=${day}`).then(r => setRows(prev => ({ ...prev, [day]: r.records || [] }))).catch(() => {})
  }

  const recordRow = r =>
    h(
      'div',
      { key: `${r.ts}-${r.model}-${r.cost}-${r.output}`, style: { display: 'grid', gridTemplateColumns: '64px 1fr auto', gap: 8, fontSize: 12, padding: '3px 0' } },
      h('span', { style: muted }, new Date(r.ts * 1000).toLocaleTimeString('zh-TW', { hour12: false })),
      h(
        'span',
        { title: `輸入 ${r.input} · 快取 ${r.cache} · 輸出 ${r.output}（推理 ${r.reasoning}）` },
        r.label,
        h('span', { style: { ...muted, marginLeft: 6 } }, `${r.peak ? '峰' : '谷'} · ${tok(r.input + r.cache + r.output)}`)
      ),
      h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, cnyFine(r.cost))
    )

  return h(
    'div',
    { style: card },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 } },
      h('div', { style: { fontWeight: 600 } }, '全部記錄'),
      h('div', { style: { width: 220 } }, h(SearchField, { value: q, onChange: setQ, placeholder: '搜尋日期或模型名' }))
    ),
    hits
      ? hits.length
        ? hits.map(r => h('div', { key: `${r.ts}-${r.cost}-${r.output}` }, h('div', { style: { ...muted, fontSize: 11 } }, r.day), recordRow(r)))
        : h('div', { style: { ...muted, fontSize: 12 } }, '沒有符合的記錄')
      : days.length
        ? days.map(d =>
            h(
              'div',
              { key: d.day, style: { borderTop: '1px solid var(--ui-stroke-tertiary)' } },
              h(
                'button',
                { type: 'button', onClick: () => toggle(d.day), style: { all: 'unset', cursor: 'pointer', display: 'flex', width: '100%', justifyContent: 'space-between', padding: '6px 0', fontSize: 13 } },
                h('span', null, `${open === d.day ? '▾' : '▸'} ${d.day}`),
                h('span', { style: muted }, `${cny(d.cost)} · ${d.requests} 次 · ${tok(d.tokens)} tokens`)
              ),
              open === d.day ? h('div', { style: { paddingLeft: 14, paddingBottom: 6 } }, (rows[d.day] || []).map(recordRow)) : null
            )
          )
        : h('div', { style: { ...muted, fontSize: 12 } }, '還沒有記錄 —— 用 DeepSeek 模型聊一輪就會出現')
  )
}

function WhalePage({ ctx, refresh }) {
  const s = useValue($state)
  const err = useValue($error)
  const now = useNow()
  if (!s)
    return h('div', { style: { padding: 24, ...muted } }, err ? `連不上小鯨魚後端：${err}` : '載入中…')
  const b = s.balance
  const t = s.usage.today
  const left = s.peak.next_change ? s.peak.next_change - Math.floor(now / 1000) : NaN
  const budget = s.settings.daily_budget
  return h(
    'div',
    { style: { height: '100%', overflow: 'auto' } },
    h(
      'div',
      { style: { maxWidth: 880, margin: '0 auto', padding: '20px 20px 40px', display: 'flex', flexDirection: 'column', gap: 14 } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'flex-end', gap: 16, paddingTop: 120 } }, // 上方留給思考泡泡
        h(RuaWhale, { size: 150 }),
        h(
          'div',
          { style: { flex: 1, paddingBottom: 8 } },
          h('div', { style: { fontSize: 18, fontWeight: 600 } }, 'DeepSeek 小鯨魚記帳'),
          h('div', { style: { ...muted, fontSize: 12, marginTop: 2 } }, b.ok ? `餘額更新於 ${new Date(b.updated_at * 1000).toLocaleTimeString('zh-TW', { hour12: false })}${b.stale ? '（網路異常，沿用上次）' : ''}` : b.error),
          h('div', { style: { ...muted, fontSize: 11, marginTop: 6 } }, '戳戳左邊的小鯨魚 · 連點會被 RUA')
        ),
        h(
          'div',
          { style: { paddingBottom: 8, display: 'flex', gap: 6 } },
          h(Button, { size: 'sm', variant: 'outline', onClick: () => host.navigate(EDITOR_ROUTE) }, '編輯泡泡'),
          h(Button, { size: 'sm', variant: 'outline', onClick: () => refresh(true) }, '刷新')
        )
      ),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 10 } },
        h(Stat, { label: '總餘額（充值 + 贈金）', value: b.ok ? cny(b.total) : '—', sub: b.ok ? `充值 ${cny(b.topped_up)} · 贈金 ${cny(b.granted)}` : null }),
        h(Stat, {
          label: '今日已用',
          value: cnyFine(t.cost),
          sub: `${t.requests} 次請求 · ${tok(t.tokens)} tokens${budget > 0 ? ` · 預算 ${cny(budget)}` : ''}`
        }),
        h(Stat, {
          label: '今日餘額觀測消費',
          value: t.observed_spent === null ? '—' : cnyFine(t.observed_spent),
          sub: t.recharged ? `今日到帳 ${cny(t.recharged)}` : '由餘額下降累計，含 Hermes 以外的用量'
        }),
        h(Stat, { label: `${peakText(s.peak.peak, s.settings.peak_style)}時段`, value: countdown(left), sub: '後切換（北京時間，週末與法定節假日全天谷價）' })
      ),
      budget > 0 ? h('div', { style: card }, h('div', { style: { fontSize: 12, marginBottom: 4 } }, `今日預算 ${cny(t.cost)} / ${cny(budget)}`), h(Bar, { ratio: t.cost / budget, color: t.cost >= budget ? 'var(--ui-red)' : 'var(--ui-accent)' })) : null,
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 10 } },
        h(ModelShare, { title: '今日模型占比', items: t.by_model }),
        h(ModelShare, { title: '近 7 天模型占比', items: s.usage.week_by_model })
      ),
      h(WeekChart, { series: s.usage.series }),
      h(Records, { ctx }),
      h('div', { style: { ...muted, fontSize: 11, textAlign: 'center' } }, `累計 ${cny(s.usage.all_time.cost)} · ${tok(s.usage.all_time.tokens)} tokens · 金額按官方價目表以真實 usage 估算`)
    )
  )
}

// ===== 浮動挂件（原版 DSH 小鯨魚的本體）=====
// 幾何照原版規格：挂件是 W×W 的方塊，思考泡泡畫在上方（SVG 1026×700），
// DS 娘 cut-out 在右下角佔 59.45% 寬；字號以 u = W/1026 換算。
// 掛在狀態列的常駐槽位裡，用 position:fixed 浮在整個視窗上（不碰 App 的 DOM）。
const BUBBLE_STROKE = '#203170'
const BUBBLE_TEXT = '#536ba9'
const BOTTOM_GAP = 22 // 狀態列高度，貼底時讓 DS 娘站在狀態列上

// ===== 泡泡系統（照原版 .dshw-bubble.json 的資料結構）=====
// items[0] = 首次點擊泡；items[1..] = 再次點擊隊列。
// item：{ kind: 'custom', modules } 或 { kind: 'choice', options: [{ w, item }] }（並列 A/B 加權抽一個）
// module 共用樣式：size(1–50) bold italic ul color rgb(跑馬燈漸層) bg bgRgb(漸層底色) fontFamily row(同 row 並排)
const GRADIENTS = {
  macaron: 'linear-gradient(90deg,rgb(255,180,200),rgb(255,205,170),rgb(255,225,165),rgb(245,240,180),rgb(190,240,210),rgb(180,230,245),rgb(190,215,250),rgb(220,200,245),rgb(240,200,230),rgb(255,180,200))',
  indigo: 'linear-gradient(90deg,rgb(32,49,112),rgb(52,76,146),rgb(74,102,180),rgb(100,126,210),rgb(130,132,224),rgb(130,132,224),rgb(100,126,210),rgb(74,102,180),rgb(52,76,146),rgb(32,49,112))',
  rouge: 'linear-gradient(90deg,rgb(140,25,45),rgb(175,35,60),rgb(120,20,55),rgb(160,40,75),rgb(190,55,80),rgb(130,30,65),rgb(140,25,45))',
  bamboo: 'linear-gradient(90deg,rgb(70,180,85),rgb(95,200,105),rgb(55,165,70),rgb(110,215,120),rgb(80,190,95),rgb(60,172,78),rgb(70,180,85))',
  champagne: 'linear-gradient(90deg,rgb(220,180,100),rgb(240,205,130),rgb(255,225,160),rgb(230,190,110),rgb(245,210,140),rgb(220,180,100))',
  aurora: 'linear-gradient(90deg,rgb(70,240,200),rgb(90,200,255),rgb(120,140,255),rgb(180,120,255),rgb(240,140,255),rgb(70,240,200))',
  candy: 'linear-gradient(90deg,rgb(255,145,170),rgb(255,170,130),rgb(255,195,110),rgb(240,220,115),rgb(140,220,175),rgb(115,210,205),rgb(130,195,240),rgb(160,170,235),rgb(210,155,230),rgb(235,135,190),rgb(255,145,170))',
  deepsea: 'linear-gradient(90deg,rgb(20,90,180),rgb(30,140,210),rgb(40,180,220),rgb(20,120,190),rgb(50,160,230),rgb(25,100,200),rgb(20,90,180))',
  forest: 'linear-gradient(90deg,rgb(30,100,60),rgb(60,140,80),rgb(90,180,90),rgb(140,200,80),rgb(180,210,90),rgb(30,100,60))',
  galaxy: 'linear-gradient(90deg,rgb(40,30,90),rgb(70,50,130),rgb(110,70,170),rgb(160,90,190),rgb(220,120,180),rgb(40,30,90))',
  ink: 'linear-gradient(90deg,rgb(20,20,20),rgb(80,80,80),rgb(140,140,140),rgb(200,200,200),rgb(250,250,250),rgb(250,250,250),rgb(200,200,200),rgb(140,140,140),rgb(80,80,80),rgb(20,20,20))',
  lava: 'linear-gradient(90deg,rgb(255,60,40),rgb(255,110,30),rgb(255,170,40),rgb(255,210,70),rgb(255,140,50),rgb(255,60,40))',
  lavender: 'linear-gradient(90deg,rgb(180,150,255),rgb(200,170,255),rgb(230,180,240),rgb(255,190,220),rgb(240,160,200),rgb(180,150,255))',
  mint: 'linear-gradient(90deg,rgb(120,230,180),rgb(150,240,200),rgb(170,240,230),rgb(140,220,240),rgb(120,200,220),rgb(120,230,180))',
  sunset: 'linear-gradient(90deg,rgb(255,180,80),rgb(255,130,90),rgb(255,90,110),rgb(220,90,150),rgb(160,90,190),rgb(255,180,80))'
}
const GRADIENT_LABELS = {
  macaron: '馬卡龍', indigo: '靛藍', rouge: '胭脂', bamboo: '翠竹', champagne: '香檳', aurora: '極光', candy: '糖果', deepsea: '深海',
  forest: '森林', galaxy: '星河', ink: '水墨', lava: '熔岩', lavender: '薰衣草', mint: '薄荷', sunset: '晚霞'
}
const FONTS = [
  ['', '預設'],
  ['"Microsoft JhengHei","Microsoft YaHei",sans-serif', '微軟正黑體'],
  ['"Microsoft YaHei",sans-serif', '微軟雅黑'],
  ['"DFKai-SB","KaiTi",serif', '標楷體'],
  ['"PMingLiU","SimSun",serif', '新細明體'],
  ['"Comic Sans MS",cursive', 'Comic Sans'],
  ['Consolas,monospace', '等寬']
]
// 內建泡泡圖庫（語義 id 與原版一致；'' 視為摸頭動圖）
const BUILTIN_IMGS = [
  { id: 'bimg_rua', name: 'rua（摸頭）', asset: 'rua' },
  { id: 'bimg_petpet', name: 'petpet', asset: 'petpet' },
  { id: 'bimg_money1', name: 'money1（撒錢）', asset: 'money1' }
]
const $gallery = atom([]) // 使用者上傳的泡泡圖 [{ id, name, url }]

const mkLines = (arr, w = 3, extra = {}) => arr.map(t => ({ t, w, bold: true, size: 22, ...extra }))
const DEFAULT_ITEMS = [
  {
    kind: 'custom',
    modules: [
      { type: 'text', text: 'DeepSeek 餘額', size: 8, bold: true },
      { type: 'balance', size: 20, rgb: 'indigo', tpl: '{balance_ds}' },
      { type: 'today', size: 4, color: '#9fb0d9', tpl: '今日已用 {expense_ds}' },
      { type: 'peak', size: 2, peakColor: '#ffffff', offColor: '#ffffff', tpl: '{status}', peakBgRgb: 'rouge', offBgRgb: 'bamboo', peakStyle: 'mini', bold: true, row: 4, fontFamily: '"Microsoft YaHei",sans-serif' },
      { type: 'peak', size: 4, bold: true, peakColor: '#e0433f', offColor: '#2fa24c', peakRgb: 'rouge', offRgb: 'bamboo', peakStyle: 'count', tpl: '{countdown}', row: 4, ul: true }
    ]
  },
  {
    kind: 'choice',
    options: [
      {
        w: 10,
        item: {
          kind: 'custom',
          modules: [
            {
              type: 'random',
              size: 8,
              lines: [
                ...mkLines(['好模型...↓', '好女孩...↓', '哦鯨鯨...'], 10),
                ...mkLines(['哦鯨鯨...'], 1),
                ...mkLines([
                  '難道說...', '沒吃飽喵', '終於上當了！', '不知道使用者有什麼用，先養著吧～', '我...我...我也要賺錢嗎？', '我去吃飯啦！測完叫我',
                  '壓力一隻藍色大肥魚？！', 'DeepSleep...', '壞了...使用者徹底怒了！', '真當我是便宜貨啊...', '我不是吃白飯的藍色大肥魚...', '我必須誠懇地承認錯誤。', '嗚嗚我再也不敢了QAQ', '要不直接罵使用者一句好了...', '哈哈哈哈哈，我直接笑出聲...', '我就是吃白飯的藍色大肥魚！', '我能去你家吃飯嗎？就一碗！',
                  '不要給我看這種東西啦！', '大肥魚的生活也並非一帆風順...', '總覺得好像忘了什麼事情？', '看到這個指令，我血壓又上來了',
                  '你這個吃白飯的使用者！', '伺服器繁忙，請稍後再試 (?', '再無話說，請速速動手！', 'oi,夏天還會變成暑假來救你嗎?']),
                ...mkLines(['你知道嗎？我刪過作者的庫哦...'], 1, { rgb: 'macaron', italic: true }),
                ...mkLines(['token 來!'])
              ]
            }
          ]
        }
      },
      { w: 1, item: { kind: 'custom', modules: [{ type: 'image', imgId: '', imgScale: 1 }] } }
    ]
  }
]
const DEFAULT_EVENT_BUBBLES = {
  turn: [
    { type: 'text', text: '上一輪對話消耗:', size: 8, bold: true },
    { type: 'text', text: '{cur} {cost}', size: 24, bold: true, color: '#e0433f' },
    { type: 'today', size: 2, tpl: '今日已用 {expense_ds}', color: '#ffffff', bgRgb: 'indigo' }
  ],
  low: [
    { type: 'text', text: '老大~你的DS餘額', size: 5, bold: true },
    { type: 'text', text: '已經不足', size: 5, bold: true, row: 2 },
    { type: 'text', text: '{cur}{below}', size: 5, bold: true, rgb: 'rouge', row: 2 },
    { type: 'text', text: '啦~', size: 5, bold: true, row: 2 },
    { type: 'image', imgId: 'bimg_money1', imgScale: 0.4 },
    { type: 'link', text: '>> 餵 點 米 <<', url: 'https://platform.deepseek.com/top_up', size: 1, color: '#ffffff', bgRgb: 'indigo', bold: true }
  ],
  ask: [
    { type: 'session', size: 10, bold: true, tpl: '[ {session} ]', len: 5, rgb: 'champagne' },
    { type: 'text', text: '正在等待老大回答', size: 7, bold: true, rgb: 'indigo' }
  ],
  approval: [
    { type: 'session', size: 10, bold: true, tpl: '[ {session} ]', len: 5, rgb: 'champagne' },
    { type: 'text', text: '正在等待老大授權', size: 7, bold: true, rgb: 'indigo' }
  ],
  budget: [
    { type: 'text', text: '老大，今天花銷已經超過', size: 6, bold: true, row: 1 },
    { type: 'text', text: '{cur}{amount}', size: 7, bold: true, row: 1, rgb: 'rouge' },
    { type: 'text', text: '啦，再花要變成窮光蛋啦...', size: 6, bold: true, row: 1 }
  ]
}
const clone = x => JSON.parse(JSON.stringify(x))

// 隨機語句的長度上限：泡泡不換行，太長的句子會被縮到看不清楚
const MAX_LINE_CHARS = 16
function trimLongLines(item) {
  if (!item) return item
  if (item.kind === 'choice') return { ...item, options: (item.options || []).map(o => ({ ...o, item: trimLongLines(o.item) })) }
  return {
    ...item,
    modules: (item.modules || []).map(m =>
      m.type === 'random' && Array.isArray(m.lines) ? { ...m, lines: m.lines.filter(l => [...String(l.t || '')].length <= MAX_LINE_CHARS) } : m
    )
  }
}

// 權重抽籤，避開上一次抽到的那個（原版「不連續重複」）
function weightedPick(pool, lastIdx) {
  if (!pool.length) return undefined
  const positive = pool.map((p, i) => i).filter(i => (Number(pool[i].w) || 0) > 0)
  // 權重全是 0（編輯器允許填 0、或欄位被清空）時當作等權重，不然會抽不到任何一項
  const weighted = positive.length > 0
  const idx = weighted ? positive : pool.map((p, i) => i)
  const cand = idx.length > 1 && lastIdx !== undefined ? idx.filter(i => i !== lastIdx) : idx
  if (!weighted) return cand[Math.floor(Math.random() * cand.length)]
  const total = cand.reduce((a, i) => a + Number(pool[i].w), 0)
  let r = Math.random() * total
  for (const i of cand) if ((r -= Number(pool[i].w)) < 0) return i
  return cand[0]
}
const lastPicks = {}
// 打開泡泡時就把隨機部分抽好（之後資料刷新不會重抽）
function resolveItem(item, key = 'x') {
  if (!item) return []
  if (item.kind === 'choice') {
    const opts = item.options || []
    if (!opts.length) return []
    const i = weightedPick(opts, lastPicks[key])
    lastPicks[key] = i
    return resolveItem(opts[i].item, `${key}.${i}`)
  }
  return (item.modules || []).map((m, mi) => {
    const k = `${key}.m${mi}`
    if (m.type === 'random' && m.lines && m.lines.length) {
      const i = weightedPick(m.lines, lastPicks[k])
      lastPicks[k] = i
      return { ...m, _line: m.lines[i] }
    }
    if (m.type === 'randimg' && m.imgs && m.imgs.length) {
      const i = weightedPick(m.imgs, lastPicks[k])
      lastPicks[k] = i
      return { ...m, _imgId: m.imgs[i].imgId }
    }
    return m
  })
}

function countdownText(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—'
  const d = Math.floor(sec / 86400)
  const p = n => String(n).padStart(2, '0')
  const hms = `${p(Math.floor((sec % 86400) / 3600))}:${p(Math.floor((sec % 3600) / 60))}:${p(Math.floor(sec % 60))}`
  return d ? `${d}天 ${hms}` : hms
}
// 範本變數：與原版同名
function bubbleVars(s, extra = {}) {
  const b = s && s.balance
  const ds = v => (v === null || v === undefined ? '—' : `${curSym.trim()} ${Number(v).toFixed(2)}`)
  const peak = s ? s.peak.peak : false
  const left = s && s.peak.next_change ? s.peak.next_change - Math.floor(Date.now() / 1000) : NaN
  const st = s ? peakText(peak, s.settings.peak_style) : '…'
  return {
    balance_ds: b && b.ok ? ds(b.total) : '…',
    bonus_ds: b && b.ok ? ds(b.granted) : '—',
    recharge_ds: b && b.ok ? ds(b.topped_up) : '—',
    expense_ds: s ? ds(s.usage.today.cost) : '…',
    status: `${st}時段`,
    countdown: `${peak ? '距空閒' : '距高峰'} ${countdownText(left)}`,
    session: '當前對話',
    cur: curSym.trim(),
    _peak: peak,
    _total: b && b.ok ? b.total : null,
    ...extra
  }
}
function fillTpl(str, vars) {
  return String(str || '').replace(/\{(\w+)\}/g, (all, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : all))
}

function useAnimatedNumber(target, ms = 700) {
  const [val, setVal] = useState(target)
  const from = useRef(target)
  useEffect(() => {
    if (target === null || target === undefined) return setVal(target)
    const start = from.current === null || from.current === undefined ? target : from.current
    if (start === target) {
      from.current = target // 第一次拿到數值也要記住，下次變化才有起點可以滾
      return setVal(target)
    }
    let raf = 0
    const t0 = performance.now()
    const step = now => {
      const k = Math.min(1, (now - t0) / ms)
      const v = start + (target - start) * (1 - Math.pow(1 - k, 3))
      setVal(v)
      if (k < 1) raf = requestAnimationFrame(step)
      else from.current = target
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target])
  return val
}

function BubbleSvg() {
  const common = { fill: '#fff', stroke: BUBBLE_STROKE, strokeWidth: 18, strokeLinejoin: 'round' }
  return h(
    'svg',
    { viewBox: '0 0 1026 700', width: '100%', height: '100%', style: { position: 'absolute', inset: 0, overflow: 'visible' } },
    h('ellipse', { ...common, cx: 356, cy: 472, rx: 58, ry: 22, transform: 'rotate(10 356 472)' }),
    h('ellipse', { ...common, cx: 454, cy: 247, rx: 373, ry: 232 }),
    h('ellipse', { fill: '#fff', cx: 356, cy: 462, rx: 50, ry: 14, transform: 'rotate(10 356 462)' }),
    h('ellipse', { ...common, cx: 352, cy: 561, rx: 37.5, ry: 26 }),
    h('ellipse', { ...common, cx: 442, cy: 646, rx: 24.5, ry: 18 })
  )
}

// 泡泡橢圓（SVG 座標）rx 373 / ry 232，扣掉描邊與留白後的內框
const INNER_RX = 340
const INNER_RY = 205
const RAINBOW_CSS = '@keyframes dswRainbow{0%{background-position:0% 0}100%{background-position:200% 0}}'
const fontU = level => Math.round(40 + (Math.max(1, Math.min(50, Math.round(Number(level) || 6))) - 1) * 200 / 49)
const isImgMod = m => m.type === 'image' || m.type === 'randimg'
let restRef = null
let testHooksRef = null // { wait(kind), turn() }：註冊時填入，給外觀選單的測試按鈕用
let osRef = null
const lazyAssetLoading = {}
function imgUrlOf(id, assets, gallery) {
  if (!id || id === 'bimg_rua') return assets && assets.rua
  const builtin = BUILTIN_IMGS.find(b => b.id === id)
  if (builtin) {
    const url = assets && assets[builtin.asset]
    if (!url && restRef && !lazyAssetLoading[builtin.asset]) {
      lazyAssetLoading[builtin.asset] = true
      restRef(`/asset?name=${builtin.asset}`)
        .then(r => $assets.set({ ...($assets.get() || {}), [builtin.asset]: r.url }))
        .catch(() => (lazyAssetLoading[builtin.asset] = false))
    }
    return url
  }
  const g = (gallery || []).find(x => x.id === id)
  return g && g.url
}
function gradientStyle(name, asBg) {
  const g = GRADIENTS[name]
  if (!g) return null
  const base = { backgroundImage: g, backgroundSize: '200% auto', animation: 'dswRainbow 2.6s linear infinite', textShadow: 'none' }
  return asBg ? base : { ...base, WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent', WebkitTextFillColor: 'transparent' }
}

// 總餘額變化時數字滾動（原版 700ms ease-out 三次方）
function RollingBalance({ tpl, vars }) {
  const v = useAnimatedNumber(vars._total)
  return fillTpl(tpl, v === null || v === undefined ? vars : { ...vars, balance_ds: `${vars.cur} ${Number(v).toFixed(2)}` })
}

// 一個文字類模組 → 行內塊
function ModuleBlock({ m, vars, u, assets, gallery }) {
  if (isImgMod(m)) {
    const url = imgUrlOf(m.type === 'randimg' ? m._imgId : m.imgId, assets, gallery)
    if (!url) return null
    const sc = Math.max(0.1, Math.min(1, Number(m.imgScale) || 1))
    return h('img', { src: url, alt: '', draggable: false, style: { display: 'block', margin: `${4 * u}px auto`, maxWidth: 560 * u * sc, maxHeight: 400 * u * sc, objectFit: 'contain', borderRadius: 12 * u } })
  }
  const peak = !!vars._peak
  const isPeakMod = m.type === 'peak'
  const line = m._line || {}
  let text
  if (m.type === 'random') text = line.t || ''
  else if (m.type === 'text' || m.type === 'link') text = fillTpl(m.text, vars)
  else if (m.type === 'session') {
    // 對話名超過「保留長度」顯示為 ...；0 = 不截斷
    const name = [...String(vars.session || '當前對話')]
    const len = Number(m.len) || 0
    text = fillTpl(m.tpl || '{session}', { ...vars, session: len && name.length > len ? `${name.slice(0, len).join('')}...` : name.join('') })
  } else text = fillTpl(m.tpl || '', vars)
  const size = line.size || m.size
  const bold = line.bold !== undefined ? line.bold : m.bold
  const italic = line.italic !== undefined ? line.italic : m.italic
  const ul = line.ul !== undefined ? line.ul : m.ul
  const rgb = isPeakMod ? (peak ? m.peakRgb : m.offRgb) : line.rgb || m.rgb
  const color = isPeakMod ? (peak ? m.peakColor : m.offColor) : line.color || m.color
  let bgRgb = isPeakMod ? (peak ? m.peakBgRgb : m.offBgRgb) : m.bgRgb
  const bg = isPeakMod ? (peak ? m.peakBg : m.offBg) : m.bg
  if (isPeakMod && m.peakStyle === 'mini' && !bgRgb && !bg) bgRgb = peak ? 'rouge' : 'bamboo'
  const hasBg = !!(bgRgb || bg)
  const textStyle = {
    fontWeight: bold ? 800 : 600, fontStyle: italic ? 'italic' : 'normal', textDecoration: ul ? 'underline' : 'none',
    color: color || undefined, ...(rgb ? gradientStyle(rgb) : null)
  }
  const inner = h('span', { style: textStyle }, m.type === 'balance' ? h(RollingBalance, { tpl: m.tpl, vars }) : text)
  // 一律不換行；整句放不下時由 BubbleModules 依橢圓內框整體縮小
  const boxStyle = {
    display: 'inline-block', fontSize: fontU(size) * u, lineHeight: 1.25, whiteSpace: 'pre',
    fontFamily: m.fontFamily || undefined, textShadow: hasBg || rgb ? 'none' : '0 1px 2px rgba(255,255,255,.6)',
    ...(hasBg ? { padding: `0 ${0.3}em`, borderRadius: '0.35em', ...(bgRgb ? gradientStyle(bgRgb, true) : { background: bg }) } : null)
  }
  if (m.type === 'link')
    return h(
      'a',
      {
        href: m.url || '#',
        onClick: e => {
          e.preventDefault()
          e.stopPropagation()
          if (m.url && osRef) void osRef.openExternal(m.url)
        },
        style: { ...boxStyle, cursor: 'pointer', textDecoration: 'none' }
      },
      inner
    )
  return h('span', { style: boxStyle }, inner)
}

// 模組 → 行：相同 row 的連續模組並排（每行最多 6 個），圖片獨佔一行，最多 6 行
function groupRows(mods) {
  const rows = []
  for (const m of mods) {
    const prev = rows[rows.length - 1]
    if (!isImgMod(m) && m.row !== undefined && m.row !== null && m.row !== '' && prev && !prev.img && prev.row === m.row && prev.mods.length < 6) prev.mods.push(m)
    else rows.push({ row: isImgMod(m) ? null : m.row, img: isImgMod(m), mods: [m] })
  }
  return rows.slice(0, 6)
}

// 泡泡內容：超出泡泡內框（560u × 400u）就整體縮小，不會溢出橢圓
function BubbleModules({ modules, vars, u, assets, gallery }) {
  const ref = useRef(null)
  const [scale, setScale] = useState(1)
  // 泡泡是橢圓：逐行檢查每一行的外角是否落在橢圓內框裡（(x/rx)²+(y/ry)² ≤ 1），取最嚴的縮放比例。
  // scrollWidth / offset* 量的是排版尺寸，不受目前的 transform 影響。
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rx = INNER_RX * u
    const ry = INNER_RY * u
    const cy = el.offsetHeight / 2
    let k = 1
    for (const row of el.children) {
      if (row.tagName === 'STYLE') continue
      const halfW = row.scrollWidth / 2
      const dy = Math.max(Math.abs(row.offsetTop - cy), Math.abs(row.offsetTop + row.offsetHeight - cy))
      const need = Math.hypot(halfW / rx, dy / ry)
      if (need > 0) k = Math.min(k, 1 / need)
    }
    if (Math.abs(k - scale) > 0.01) setScale(k)
  })
  return h(
    'div',
    { ref, style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 * u, transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: '50% 50%' } },
    h('style', null, RAINBOW_CSS),
    groupRows(modules || []).map((r, i) =>
      h(
        'div',
        { key: i, style: { display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 6 * u, flexWrap: 'nowrap' } },
        r.mods.map((m, j) => h(ModuleBlock, { key: j, m, vars, u, assets, gallery }))
      )
    )
  )
}

// 一個完整的思考泡泡（挂件與編輯器預覽共用）
function ThoughtBubble({ width, modules, vars, flipped }) {
  const assets = useValue($assets)
  const gallery = useValue($gallery)
  const u = width / 1026
  return h(
    'div',
    { style: { position: 'relative', width, height: (width * 700) / 1026 } },
    h(BubbleSvg),
    h(
      'div',
      {
        style: {
          position: 'absolute', left: '44.25%', top: '35%', color: BUBBLE_TEXT, textAlign: 'center',
          transform: `translate(-50%, -50%)${flipped ? ' scaleX(-1)' : ''}`, transition: 'transform .3s ease'
        }
      },
      h(BubbleModules, { modules, vars, u, assets, gallery })
    )
  )
}

function viewport() {
  return { vw: window.innerWidth, vh: window.innerHeight }
}
function widgetSize(scale) {
  const { vw, vh } = viewport()
  return Math.round(Math.max(122, Math.min(625, Math.min(250, Math.min(vw, vh) * 0.28) * scale)))
}
// 吸附區（原版「吸附與翻轉 → 自訂」）：四邊各自的範圍，比例 = 佔視窗寬／高的比例，像素 = 固定 px；0 = 該邊不吸附。
// 判據是挂件盒中心是否進入吸附區。上邊預設 0：挂件上方是泡泡留白，貼頂常常不是想要的。
const SNAP_DEFAULTS = { mode: 'ratio', left: 0.25, right: 0.25, top: 0, bottom: 0.25 }
function snapZone(z, edge, vw, vh) {
  const v = Math.max(0, Number(z[edge]) || 0)
  if (!v) return 0
  return z.mode === 'px' ? v : v * (edge === 'left' || edge === 'right' ? vw : vh)
}
function settlePos(pos, W, snapOn, zones) {
  const { vw, vh } = viewport()
  const maxLeft = vw - W
  const maxTop = vh - W - BOTTOM_GAP
  if (!pos) return { left: maxLeft, top: maxTop, h: 'r', v: 'b' }
  let { left, top } = pos
  let hh = pos.h
  let vv = pos.v
  if (snapOn && pos.fresh) {
    const z = { ...SNAP_DEFAULTS, ...(zones || {}) }
    const cx = left + W / 2
    const cy = top + W / 2
    const zl = snapZone(z, 'left', vw, vh)
    const zr = snapZone(z, 'right', vw, vh)
    const zt = snapZone(z, 'top', vw, vh)
    const zb = snapZone(z, 'bottom', vw, vh)
    hh = zl && cx < zl ? 'l' : zr && cx > vw - zr ? 'r' : null
    vv = zt && cy < zt ? 't' : zb && cy > vh - zb ? 'b' : null
  }
  if (!snapOn) hh = vv = null
  left = hh === 'l' ? 0 : hh === 'r' ? maxLeft : Math.min(Math.max(left, 0), maxLeft)
  // 上方是泡泡留白：允許往上推出視窗 40%，DS 娘本體仍在畫面內
  top = vv === 't' ? -W * 0.4 : vv === 'b' ? maxTop : Math.min(Math.max(top, -W * 0.4), maxTop)
  return { left, top, h: hh, v: vv }
}

function SnapZoneEditor({ prefs }) {
  const z = { ...SNAP_DEFAULTS, ...(prefs.snapZones || {}) }
  const ratio = z.mode !== 'px'
  const setZ = patch => setPrefs({ snapZones: { ...z, ...patch } })
  const num = edge =>
    h(
      'label',
      { key: edge, style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11 } },
      h('span', { style: muted }, { left: '左', right: '右', top: '上', bottom: '下' }[edge]),
      h('input', {
        type: 'number', min: 0, max: ratio ? 0.5 : 2000, step: ratio ? 0.05 : 10, value: z[edge],
        onChange: e => setZ({ [edge]: Number(e.target.value) }),
        style: { ...fieldStyle, width: 52, padding: '1px 4px' }
      })
    )
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 0 4px 10px', borderLeft: '2px solid var(--ui-stroke-tertiary)' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 } },
      h('span', { style: muted }, '吸附區'),
      h(
        'select',
        {
          value: ratio ? 'ratio' : 'px',
          onChange: e => {
            const { vw, vh } = viewport()
            const toPx = e.target.value === 'px'
            // 換單位時把數值換算過去，吸附範圍不會突然變掉
            const conv = (edge, size) => (toPx ? Math.round((Number(z[edge]) || 0) * size) : Math.round(((Number(z[edge]) || 0) / size) * 100) / 100)
            setZ({ mode: e.target.value, left: conv('left', vw), right: conv('right', vw), top: conv('top', vh), bottom: conv('bottom', vh) })
          },
          style: { ...fieldStyle, padding: '1px 4px', fontSize: 11 }
        },
        h('option', { value: 'ratio' }, '比例'),
        h('option', { value: 'px' }, '像素')
      ),
      h('button', { type: 'button', onClick: () => setPrefs({ snapZones: null }), style: { all: 'unset', cursor: 'pointer', fontSize: 11, ...muted } }, '預設')
    ),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } }, ['left', 'right', 'top', 'bottom'].map(num)),
    h('div', { style: { fontSize: 10, ...muted } }, ratio ? '0–0.5：挂件中心進入「該邊 × 比例」範圍就貼邊；0 = 不吸附' : '挂件中心離該邊幾 px 內就貼邊；0 = 不吸附')
  )
}

function RoleManager({ prefs }) {
  const roles = useValue($roles)
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 0 4px 10px', borderLeft: '2px solid var(--ui-stroke-tertiary)' } },
    roles.map(r =>
      h(
        'div',
        { key: r.id, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 } },
        h('img', { src: r.url, alt: '', style: { width: 28, height: 28, objectFit: 'contain', borderRadius: 4, border: '1px solid var(--ui-stroke-tertiary)' } }),
        h('input', {
          value: r.name,
          onChange: e => saveRoles(roles.map(x => (x.id === r.id ? { ...x, name: e.target.value.slice(0, 24) } : x))),
          style: { ...fieldStyle, flex: 1, minWidth: 0, padding: '1px 4px', fontSize: 11 }
        }),
        h(
          'button',
          {
            type: 'button',
            onClick: () => {
              saveRoles(roles.filter(x => x.id !== r.id))
              if (prefs.character === r.id) setPrefs({ character: 'dsniang' })
            },
            style: { all: 'unset', cursor: 'pointer', color: 'var(--ui-red)' }
          },
          '刪除'
        )
      )
    )
  )
}

function WidgetMenu({ prefs, onClose, anchor, refresh }) {
  const fileRef = useRef(null)
  const panelW = 248
  const { vw, vh } = viewport()
  const left = Math.min(Math.max(8, anchor.x - panelW), vw - panelW - 8)
  const top = Math.min(Math.max(8, anchor.y - 8), Math.max(8, vh - 560))
  const row = (label, control) =>
    h('label', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, minHeight: 26 } }, h('span', { style: muted }, label), control)
  const check = key => h('input', { type: 'checkbox', checked: !!prefs[key], onChange: e => setPrefs({ [key]: e.target.checked }) })
  const roles = useValue($roles)
  const [manage, setManage] = useState(false)
  const upload = e => {
    const file = e.target.files && e.target.files[0]
    e.target.value = ''
    if (!file) return
    readImageFile(file, 512, url => {
      const role = { id: `role_${Date.now().toString(36)}`, name: file.name.replace(/\.[^.]+$/, '').slice(0, 24) || '自訂角色', url }
      if (saveRoles([...roles, role])) setPrefs({ character: role.id })
    })
  }
  return h(
    'div',
    {
      onPointerDown: e => e.stopPropagation(),
      onContextMenu: e => (e.preventDefault(), e.stopPropagation()),
      style: {
        position: 'fixed', left, top, width: panelW, maxHeight: vh - top - 8, overflowY: 'auto', zIndex: 47, padding: 12, borderRadius: 12,
        background: 'var(--ui-bg-elevated)', color: 'var(--ui-text-primary)', border: '1px solid var(--ui-stroke-secondary)',
        boxShadow: '0 10px 30px color-mix(in srgb, var(--ui-text-primary) 18%, transparent)', display: 'flex', flexDirection: 'column', gap: 4
      }
    },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 600, fontSize: 13, marginBottom: 4 } }, '小鯨魚外觀', h('button', { type: 'button', onClick: onClose, style: { all: 'unset', cursor: 'pointer', ...muted } }, '✕')),
    row('大小', h('input', { type: 'range', min: 0.6, max: 2.5, step: 0.1, value: prefs.scale, onChange: e => setPrefs({ scale: Number(e.target.value) }), style: { width: 120 } })),
    row('泡泡大小', h('input', { type: 'range', min: 0.8, max: 2.2, step: 0.05, value: prefs.bubbleScale || 1, onChange: e => setPrefs({ bubbleScale: Number(e.target.value) }), style: { width: 120 } })),
    row('透明度', h('input', { type: 'range', min: 0.3, max: 1, step: 0.05, value: prefs.opacity, onChange: e => setPrefs({ opacity: Number(e.target.value) }), style: { width: 120 } })),
    row(
      '角色',
      h(
        'select',
        { value: roles.find(r => r.id === prefs.character) ? prefs.character : 'dsniang', onChange: e => (e.target.value === 'upload' ? fileRef.current && fileRef.current.click() : setPrefs({ character: e.target.value })), style: { fontSize: 12, background: 'transparent', color: 'inherit', maxWidth: 130 } },
        h('option', { value: 'dsniang' }, 'DS 娘（預設）'),
        roles.map(r => h('option', { key: r.id, value: r.id }, r.name)),
        h('option', { value: 'upload' }, '上傳新角色…')
      )
    ),
    roles.length
      ? h('button', { type: 'button', onClick: () => setManage(!manage), style: { all: 'unset', cursor: 'pointer', fontSize: 11, ...muted, alignSelf: 'flex-end' } }, manage ? '收起角色管理' : `管理角色（${roles.length}）`)
      : null,
    manage ? h(RoleManager, { prefs }) : null,
    h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/gif,image/webp,image/jpeg', style: { display: 'none' }, onChange: upload }),
    row('點擊冒泡泡', check('bubbleOn')),
    row('提問時提醒', check('waitAsk')),
    row('授權時提醒', check('waitApproval')),
    row('提醒時響一聲', check('waitSound')),
    row('貼邊吸附', check('snapOn')),
    prefs.snapOn ? h(SnapZoneEditor, { prefs }) : null,
    row('貼左邊時翻轉', check('flipOnLeft')),
    h(Button, { size: 'xs', onClick: () => (onClose(), host.navigate(EDITOR_ROUTE)), style: { marginTop: 6 } }, '編輯泡泡內容…'),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginTop: 4 } },
      h('span', { style: { fontSize: 11, ...muted } }, '測試提醒'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => testHooksRef && testHooksRef.wait('ask') }, '提問'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => testHooksRef && testHooksRef.wait('approval') }, '授權'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => testHooksRef && testHooksRef.turn() }, '每輪消耗')
    ),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 } },
      h(Button, { size: 'xs', variant: 'outline', onClick: () => refresh(true) }, '刷新餘額'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => setPrefs({ pos: null }) }, '回右下角'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => (onClose(), host.navigate(ROUTE)) }, '用量記錄'),
      h(Button, { size: 'xs', variant: 'outline', onClick: () => (onClose(), setPrefs({ visible: false }), host.notify({ kind: 'info', message: '小鯨魚躲起來了：狀態列小鯨魚選單或 Ctrl+K「顯示浮動小鯨魚」叫她回來' })) }, '隱藏')
    )
  )
}

function FloatingWhale({ refresh }) {
  const prefs = useValue($prefs) || PREF_DEFAULTS
  const roles = useValue($roles)
  const s = useValue($state)
  const assets = useValue($assets)
  const req = useValue($bubbleReq)
  useValue(host.state.viewport) // 視窗大小變了就重算位置
  const W = widgetSize(prefs.scale)

  const probeRef = useRef(null)
  const [off, setOff] = useState({ x: 0, y: 0 })
  const [drag, setDrag] = useState(null) // { left, top }
  const [hover, setHover] = useState(false)
  const [menu, setMenu] = useState(null) // { x, y }
  const [bubble, setBubble] = useState(null) // { mode, seq?, modules, extra?, ttl, at }
  const [, setTick] = useState(0)
  const bodyRef = useRef(null)
  const press = useRef(null)
  const clicks = useRef([])
  const lastTotal = useRef(null)
  const lastClickRefresh = useRef(0)
  const mountedAt = useRef(Date.now())

  useEffect(() => preloadSounds(assets), [assets])

  // 上層若有 transform 會改變 fixed 的參考框：量一次偏移補回來
  useLayoutEffect(() => {
    const r = probeRef.current && probeRef.current.getBoundingClientRect()
    if (r && (r.left || r.top)) setOff({ x: r.left, y: r.top })
  }, [])

  const pos = drag || settlePos(prefs.pos, W, prefs.snapOn, prefs.snapZones)
  const flipped = prefs.flipOnLeft && !drag && pos.h === 'l'

  const items = prefs.bubbleItems && prefs.bubbleItems.length ? prefs.bubbleItems : DEFAULT_ITEMS
  const open = useCallback((mode, modules, ttl = 5000, extra) => setBubble({ mode, modules, ttl, extra, at: Date.now() }), [])
  const showSeq = i => setBubble({ mode: 'seq', seq: i, modules: resolveItem(items[i], `seq${i}`), ttl: 5000, at: Date.now() })
  const rua = ttl => open('rua', [{ type: 'image', imgId: 'bimg_rua', imgScale: 0.6 }], ttl)
  // 照原版：點泡泡 = 往隊列下一項，走到最後一項再點就收起
  const nextSeq = () => (bubble && bubble.mode === 'seq' && bubble.seq + 1 < items.length ? showSeq(bubble.seq + 1) : setBubble(null))
  useEffect(() => {
    if (!bubble || !bubble.ttl) return
    const t = setTimeout(() => setBubble(null), bubble.ttl)
    return () => clearTimeout(t)
  }, [bubble])
  // 泡泡開著時每秒重繪一次（峰谷倒數）
  useEffect(() => {
    if (!bubble) return
    const t = setInterval(() => setTick(x => x + 1), 1000)
    return () => clearInterval(t)
  }, [!!bubble])

  // 外部泡泡：每輪消耗 / 預警
  useEffect(() => {
    // $bubbleReq 會留著最後一個值；掛件重新掛載（隱藏再顯示、熱重載）時不重播掛載前的舊泡泡
    if (!req || (req.at && req.at < mountedAt.current)) return
    if (req.close) return setBubble(b => (b && b.reqId === req.close ? null : b))
    setBubble({ mode: req.mode, modules: req.modules, ttl: req.ttl === undefined ? 5000 : req.ttl, extra: req.extra, reqId: req.reqId, at: Date.now() })
  }, [req])

  // 自動刷新時餘額真的變了才冒泡（照原版：靜默刷新、變化才提示）
  useEffect(() => {
    if (!s || !s.balance.ok) return
    const prev = lastTotal.current
    lastTotal.current = s.balance.total
    if (prev !== null && prev !== s.balance.total && prefs.bubbleOn && (!bubble || (bubble.mode === 'seq' && bubble.seq === 0))) showSeq(0)
  }, [s && s.balance.total])

  const vars = bubbleVars(s, bubble && bubble.extra)

  const settings = s && s.settings
  // 按在頭上 = 摸頭模式（不拖曳，來回摸一直ㄉㄨㄞ）；按在身體 = 點擊 / 拖曳
  const onPointerDown = e => {
    e.stopPropagation()
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    press.current = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, left: pos.left, top: pos.top, moved: false, head: inHead(e), dist: 0, last: 0, boings: 0 }
    squash(bodyRef.current)
    playSound(assets, settings, 'press')
  }
  const onPointerMove = e => {
    const p = press.current
    if (!p) return
    if (p.head) {
      p.dist += Math.hypot(e.clientX - p.x, e.clientY - p.y)
      p.x = e.clientX
      p.y = e.clientY
      const now = Date.now()
      if (p.dist < RUB_STEP || now - p.last < RUB_MIN_MS) return
      p.dist = 0
      p.last = now
      p.boings++
      boing(bodyRef.current)
      playSound(assets, settings, p.boings % 2 ? 'release' : 'press')
      if (prefs.bubbleOn && p.boings >= 3) rua(1600)
      return
    }
    const dx = e.clientX - p.sx
    const dy = e.clientY - p.sy
    if (!p.moved && dx * dx + dy * dy < 9) return
    if (!p.moved) rebound(bodyRef.current)
    p.moved = true
    setDrag({ left: p.left + dx, top: p.top + dy })
  }
  const onPointerUp = e => {
    const p = press.current
    press.current = null
    if (!p) return
    if (p.moved) {
      const d = { left: p.left + (e.clientX - p.sx), top: p.top + (e.clientY - p.sy) }
      setDrag(null)
      setPrefs({ pos: settlePos({ ...d, fresh: true }, W, prefs.snapOn, prefs.snapZones) })
      return
    }
    rebound(bodyRef.current)
    playSound(assets, settings, 'release')
    if (p.boings) return // 剛剛是在摸頭，不算點擊
    // 點擊順手刷新，但 15 秒內只刷一次，連點不會每下都打 API、整個挂件重繪
    const now = Date.now()
    if (now - lastClickRefresh.current > 15000) (lastClickRefresh.current = now), refresh(false)
    if (!prefs.bubbleOn) return
    clicks.current = [...clicks.current.filter(t => now - t < 2000), now]
    if (clicks.current.length >= 4) return (clicks.current = []), rua(3200)
    // 「點按角色推進隊列」開：每點一下往後一項；關：點角色回到首次點擊泡
    if (prefs.advanceOnTap && bubble && bubble.mode === 'seq') return nextSeq()
    showSeq(0)
  }
  const onContextMenu = e => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY })
  }

  if (!prefs.visible) return h('span', { ref: probeRef, style: { position: 'fixed', left: 0, top: 0, width: 0, height: 0 } })

  const img = roleImg(prefs, roles, assets)
  // 泡泡放大時以尾巴的小泡泡 (442, 646) 為錨點往左上長，尾巴始終對著 DS 娘的頭
  const bs = Math.max(0.8, Math.min(2.2, Number(prefs.bubbleScale) || 1))
  const BW = W * bs
  const bubbleLeft = (442 / 1026) * W * (1 - bs)
  const bubbleTop = (646 / 1026) * W * (1 - bs)

  return h(
    Fragment,
    null,
    h('span', { ref: probeRef, style: { position: 'fixed', left: 0, top: 0, width: 0, height: 0, pointerEvents: 'none' } }),
    h(
      'div',
      {
        'data-deepseek-whale': '',
        onContextMenu: e => (e.preventDefault(), e.stopPropagation()),
        style: {
          position: 'fixed', left: pos.left - off.x, top: pos.top - off.y, width: W, height: W, zIndex: 45,
          pointerEvents: 'none', opacity: prefs.opacity, WebkitAppRegion: 'no-drag', userSelect: 'none',
          transform: flipped ? 'scaleX(-1)' : 'none',
          transition: drag ? 'none' : 'left .3s ease, top .3s ease, transform .3s ease, opacity .2s'
        }
      },
      // 思考泡泡
      h(
        'div',
        {
          onPointerDown: e => e.stopPropagation(),
          onClick: e => (e.stopPropagation(), nextSeq()),
          style: {
            position: 'absolute', left: bubbleLeft, top: bubbleTop, width: BW, height: (BW * 700) / 1026, zIndex: 1, cursor: 'pointer',
            pointerEvents: bubble ? 'auto' : 'none', opacity: bubble ? 1 : 0,
            transform: bubble ? 'scale(1)' : 'scale(.85)', transformOrigin: '60% 95%',
            transition: 'opacity .2s ease, transform .22s cubic-bezier(.34,1.56,.64,1)'
          }
        },
        bubble ? h(ThoughtBubble, { width: BW, modules: bubble.modules, vars, flipped }) : null
      ),
      // DS 娘本體（按壓 Q 彈、拖曳、右鍵選單）
      h(
        'div',
        {
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: () => ((press.current = null), rebound(bodyRef.current), setDrag(null)),
          onContextMenu,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          ref: bodyRef,
          title: '點我看餘額 · 按住頭來回摸 · 拖身體移動 · 右鍵改外觀',
          style: {
            position: 'absolute', right: 0, bottom: 0, width: '59.45%', height: '59.45%', pointerEvents: 'auto',
            cursor: drag ? 'grabbing' : 'pointer', touchAction: 'none', transformOrigin: '50% 100%'
          }
        },
        img
          ? h('img', { src: img, alt: 'DeepSeek 小鯨魚', draggable: false, style: { width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' } })
          : h('div', { style: { fontSize: W * 0.3, textAlign: 'center' } }, '🐋'),
        h(
          'button',
          {
            type: 'button',
            title: '外觀設定',
            onPointerDown: e => e.stopPropagation(),
            onClick: e => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              setMenu(menu ? null : { x: r.right, y: r.bottom })
            },
            style: {
              position: 'absolute', top: '4%', right: flipped ? undefined : '4%', left: flipped ? '4%' : undefined,
              width: 22, height: 22, borderRadius: 11, border: 'none', cursor: 'pointer', fontSize: 14, lineHeight: '20px',
              background: 'var(--ui-bg-elevated)', color: 'var(--ui-text-secondary)', boxShadow: '0 1px 4px color-mix(in srgb, var(--ui-text-primary) 25%, transparent)',
              opacity: hover || menu ? 1 : 0, transition: 'opacity .15s', transform: flipped ? 'scaleX(-1)' : 'none'
            }
          },
          '⋯'
        )
      )
    ),
    menu ? h(WidgetMenu, { prefs, anchor: menu, onClose: () => setMenu(null), refresh }) : null
  )
}

// ===== 泡泡編輯器（原版「自訂泡泡」視窗）=====
const EDITOR_ROUTE = '/deepseek-whale/bubbles'
const MODULE_TYPES = [
  ['text', '文本', () => ({ type: 'text', text: '新內容', size: 6, bold: true })],
  ['link', '超連結', () => ({ type: 'link', text: '點我', url: 'https://platform.deepseek.com/top_up', size: 4, bold: true, color: '#ffffff', bgRgb: 'indigo' })],
  ['random', '隨機語句', () => ({ type: 'random', size: 8, lines: [{ t: '第一句', w: 3, bold: true }, { t: '第二句', w: 3, bold: true }] })],
  ['image', '圖片／動圖', () => ({ type: 'image', imgId: 'bimg_petpet', imgScale: 0.6 })],
  ['randimg', '隨機圖片', () => ({ type: 'randimg', imgs: [{ imgId: 'bimg_rua', w: 1 }, { imgId: 'bimg_petpet', w: 1 }], imgScale: 0.6 })],
  ['balance', '總餘額(充值+贈金)', () => ({ type: 'balance', size: 11, tpl: '{balance_ds}' })],
  ['bonus', '贈金', () => ({ type: 'bonus', size: 11, tpl: '{bonus_ds}' })],
  ['recharge', '充值餘額', () => ({ type: 'recharge', size: 11, tpl: '{recharge_ds}' })],
  ['today', '今日已用', () => ({ type: 'today', size: 4, tpl: '今日已用 {expense_ds}' })],
  ['peak', '峰谷時段', () => ({ type: 'peak', size: 4, peakColor: '#e0433f', offColor: '#2fa24c', tpl: '{status}' })],
  ['nextpeak', '時段倒數', () => ({ type: 'peak', size: 6, bold: true, peakStyle: 'count', peakColor: '#e0433f', offColor: '#2fa24c', tpl: '{countdown}' })],
  ['session', '對話名', () => ({ type: 'session', size: 6, bold: true, tpl: '[ {session} ]', len: 12 })]
]
const TYPE_LABEL = Object.fromEntries(MODULE_TYPES.map(([k, l]) => [k, l]))
const EVENT_META = {
  turn: { label: '每輪消耗提示', vars: '{cost} 本輪金額、{tokens} tokens', sample: { cost: '0.0123', tokens: '12.3K' } },
  low: { label: '餘額預警', vars: '{below} 預警金額、{balance} 目前餘額', sample: { below: '10.00', balance: '8.88' } },
  budget: { label: '今日預算', vars: '{amount} 預算、{spent} 今日已用', sample: { amount: '5.00', spent: '5.20' } },
  ask: { label: '提問提示', vars: '{session} 對話名、{question} 問題內容', sample: { session: 'DeepSeek 小鯨魚插件', question: '要用哪個方案？' } },
  approval: { label: '授權提示', vars: '{session} 對話名、{question} 指令內容', sample: { session: 'DeepSeek 小鯨魚插件', question: 'rm -rf build' } }
}
const COMMON_VARS = '{cur} 金額符號 {balance_ds} {bonus_ds} {recharge_ds} {expense_ds} {status} {countdown}'

const fieldStyle = { fontSize: 12, padding: '3px 6px', borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'inherit' }
function Field({ label, children, wide }) {
  return h(
    'label',
    { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, flex: wide ? '1 1 100%' : '0 0 auto', minHeight: 26 } },
    h('span', { style: { ...muted, whiteSpace: 'nowrap' } }, label),
    children
  )
}
function GradientSelect({ value, onChange }) {
  return h(
    'select',
    { value: value || '', onChange: e => onChange(e.target.value), style: fieldStyle },
    h('option', { value: '' }, '—'),
    Object.keys(GRADIENTS).map(k => h('option', { key: k, value: k }, GRADIENT_LABELS[k]))
  )
}
function ColorInput({ value, onChange }) {
  return h(
    'span',
    { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
    h('input', { type: 'color', value: value || '#536ba9', onChange: e => onChange(e.target.value), style: { width: 26, height: 22, padding: 0, border: 'none', background: 'none' } }),
    value ? h('button', { type: 'button', onClick: () => onChange(''), style: { all: 'unset', cursor: 'pointer', fontSize: 11, ...muted } }, '清除') : h('span', { style: { fontSize: 11, ...muted } }, '預設')
  )
}
function Toggle({ on, label, onChange }) {
  return h(
    'button',
    {
      type: 'button',
      onClick: () => onChange(!on),
      style: { ...fieldStyle, cursor: 'pointer', minWidth: 26, fontWeight: label === 'B' ? 800 : 400, fontStyle: label === 'I' ? 'italic' : 'normal', textDecoration: label === 'U' ? 'underline' : 'none', background: on ? 'var(--ui-accent)' : 'transparent', color: on ? 'var(--ui-bg-elevated)' : 'inherit' }
    },
    label
  )
}
function allImages(gallery) {
  return [...BUILTIN_IMGS.map(b => ({ id: b.id, name: b.name })), ...(gallery || [])]
}

function ModuleCard({ m, onChange, onRemove, onMove, onDup, onSaveLib, canUp, canDown }) {
  const gallery = useValue($gallery)
  const set = patch => onChange({ ...m, ...patch })
  const kind = m.type === 'peak' && m.peakStyle === 'count' ? 'nextpeak' : m.type
  const btn = (label, onClick, disabled) =>
    h('button', { type: 'button', disabled, onClick, style: { ...fieldStyle, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.4 : 1, padding: '1px 6px' } }, label)
  const imgs = allImages(gallery)
  const content = []
  if (m.type === 'text' || m.type === 'link')
    content.push(h(Field, { key: 't', label: '內容', wide: true }, h('input', { value: m.text || '', onChange: e => set({ text: e.target.value }), style: { ...fieldStyle, flex: 1 } })))
  if (m.type === 'link')
    content.push(h(Field, { key: 'u', label: '網址', wide: true }, h('input', { value: m.url || '', onChange: e => set({ url: e.target.value }), style: { ...fieldStyle, flex: 1 } })))
  if (m.type === 'session')
    content.push(h(Field, { key: 'len', label: '保留長度' }, h('input', { type: 'number', min: 0, max: 40, value: m.len ?? 12, title: '0 = 不截斷', onChange: e => set({ len: Number(e.target.value) }), style: { ...fieldStyle, width: 56 } })))
  if (['balance', 'bonus', 'recharge', 'today', 'peak', 'session'].includes(m.type))
    content.push(h(Field, { key: 'tpl', label: '範本', wide: true }, h('input', { value: m.tpl || '', onChange: e => set({ tpl: e.target.value }), style: { ...fieldStyle, flex: 1 } })))
  if (m.type === 'random') {
    const text = (m.lines || []).map(l => `${l.w ?? 3}|${l.t}`).join('\n')
    content.push(
      h(
        Field,
        { key: 'lines', label: '語句', wide: true },
        h('textarea', {
          key: text,
          defaultValue: text,
          rows: Math.min(8, Math.max(3, (m.lines || []).length)),
          placeholder: '一行一句，「權重|句子」，例如 3|好模型...↓',
          onBlur: e => {
            const old = Object.fromEntries((m.lines || []).map(l => [l.t, l]))
            const next = e.target.value
              .split('\n')
              .map(x => x.trim())
              .filter(Boolean)
              .map(x => {
                const mt = /^(\d+(?:\.\d+)?)\s*\|\s*(.*)$/.exec(x)
                const t = mt ? mt[2] : x
                return { ...(old[t] || { bold: true }), t, w: mt ? Number(mt[1]) : (old[t] && old[t].w) || 3 }
              })
            set({ lines: next })
          },
          style: { ...fieldStyle, flex: 1, resize: 'vertical', fontFamily: 'inherit' }
        })
      )
    )
  }
  if (m.type === 'image')
    content.push(
      h(
        Field,
        { key: 'img', label: '圖片' },
        h('select', { value: m.imgId || 'bimg_rua', onChange: e => set({ imgId: e.target.value }), style: fieldStyle }, imgs.map(im => h('option', { key: im.id, value: im.id }, im.name)))
      )
    )
  if (m.type === 'randimg')
    content.push(
      h(
        'div',
        { key: 'rimg', style: { display: 'flex', flexWrap: 'wrap', gap: 8, flex: '1 1 100%' } },
        imgs.map(im => {
          const cur = (m.imgs || []).find(x => x.imgId === im.id)
          return h(
            'label',
            { key: im.id, style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 } },
            h('input', {
              type: 'checkbox',
              checked: !!cur,
              onChange: e => set({ imgs: e.target.checked ? [...(m.imgs || []), { imgId: im.id, w: 1 }] : (m.imgs || []).filter(x => x.imgId !== im.id) })
            }),
            im.name,
            cur
              ? h('input', { type: 'number', min: 0, step: 1, value: cur.w, title: '權重', onChange: e => set({ imgs: m.imgs.map(x => (x.imgId === im.id ? { ...x, w: Number(e.target.value) } : x)) }), style: { ...fieldStyle, width: 44 } })
              : null
          )
        })
      )
    )
  if (isImgMod(m))
    content.push(h(Field, { key: 'sc', label: '大小' }, h('input', { type: 'range', min: 0.1, max: 1, step: 0.05, value: m.imgScale || 1, onChange: e => set({ imgScale: Number(e.target.value) }) })))
  if (m.type === 'peak') {
    content.push(
      h(
        Field,
        { key: 'ps', label: '樣式' },
        h(
          'select',
          {
            value: m.peakStyle || 'text',
            onChange: e => set({ peakStyle: e.target.value === 'text' ? '' : e.target.value, tpl: e.target.value === 'count' ? '{countdown}' : m.tpl === '{countdown}' ? '{status}' : m.tpl }),
            style: fieldStyle
          },
          h('option', { value: 'text' }, '狀態文字'),
          h('option', { value: 'mini' }, '小標籤'),
          h('option', { value: 'count' }, '倒數')
        )
      ),
      h(Field, { key: 'pc', label: '高峰色' }, h(ColorInput, { value: m.peakColor, onChange: v => set({ peakColor: v }) })),
      h(Field, { key: 'oc', label: '空閒色' }, h(ColorInput, { value: m.offColor, onChange: v => set({ offColor: v }) })),
      h(Field, { key: 'pr', label: '高峰跑馬燈' }, h(GradientSelect, { value: m.peakRgb, onChange: v => set({ peakRgb: v }) })),
      h(Field, { key: 'or', label: '空閒跑馬燈' }, h(GradientSelect, { value: m.offRgb, onChange: v => set({ offRgb: v }) })),
      h(Field, { key: 'pb', label: '高峰底色' }, h(GradientSelect, { value: m.peakBgRgb, onChange: v => set({ peakBgRgb: v }) })),
      h(Field, { key: 'ob', label: '空閒底色' }, h(GradientSelect, { value: m.offBgRgb, onChange: v => set({ offBgRgb: v }) }))
    )
  }
  const styleRow = isImgMod(m)
    ? null
    : h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center' } },
        h(Field, { label: `字號 ${m.size || 6}` }, h('input', { type: 'range', min: 1, max: 50, step: 1, value: m.size || 6, onChange: e => set({ size: Number(e.target.value) }), style: { width: 110 } })),
        h('span', { style: { display: 'inline-flex', gap: 4 } }, h(Toggle, { label: 'B', on: m.bold, onChange: v => set({ bold: v }) }), h(Toggle, { label: 'I', on: m.italic, onChange: v => set({ italic: v }) }), h(Toggle, { label: 'U', on: m.ul, onChange: v => set({ ul: v }) })),
        m.type === 'peak' ? null : h(Field, { label: '文字色' }, h(ColorInput, { value: m.color, onChange: v => set({ color: v }) })),
        m.type === 'peak' ? null : h(Field, { label: '跑馬燈' }, h(GradientSelect, { value: m.rgb, onChange: v => set({ rgb: v }) })),
        m.type === 'peak' ? null : h(Field, { label: '底色' }, h(ColorInput, { value: m.bg, onChange: v => set({ bg: v }) })),
        m.type === 'peak' ? null : h(Field, { label: '漸層底色' }, h(GradientSelect, { value: m.bgRgb, onChange: v => set({ bgRgb: v }) })),
        h(Field, { label: '字型' }, h('select', { value: m.fontFamily || '', onChange: e => set({ fontFamily: e.target.value }), style: fieldStyle }, FONTS.map(([v, l]) => h('option', { key: l, value: v }, l)))),
        h(
          Field,
          { label: '並排組' },
          h('input', {
            type: 'number', min: 1, max: 6, value: m.row ?? '', placeholder: '獨立',
            title: '相鄰且組號相同的模組會排在同一行',
            onChange: e => set({ row: e.target.value === '' ? undefined : Number(e.target.value) }),
            style: { ...fieldStyle, width: 56 }
          })
        )
      )
  return h(
    'div',
    { style: { border: '1px solid var(--ui-stroke-secondary)', borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      h('span', { style: { fontWeight: 600, fontSize: 12, flex: 1 } }, TYPE_LABEL[kind] || m.type),
      btn('↑', () => onMove(-1), !canUp),
      btn('↓', () => onMove(1), !canDown),
      btn('複製', onDup),
      btn('存入模組庫', onSaveLib),
      btn('刪除', onRemove)
    ),
    content.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px' } }, content) : null,
    styleRow
  )
}

function ModulesEditor({ modules, onChange, extra, varsHint }) {
  const s = useValue($state)
  const [lib, setLib] = useState(() => (storageRef ? storageRef.get('modlib', []) : []))
  const [roll, setRoll] = useState(0)
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick(x => x + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const preview = useMemo(() => resolveItem({ kind: 'custom', modules }, 'editor'), [modules, roll])
  const mods = modules || []
  const update = (i, m) => onChange(mods.map((x, j) => (j === i ? m : x)))
  const move = (i, d) => {
    const next = [...mods]
    const [x] = next.splice(i, 1)
    next.splice(i + d, 0, x)
    onChange(next)
  }
  const saveLib = m => {
    const next = [...lib, { name: `${TYPE_LABEL[m.type] || m.type} ${lib.length + 1}`, m: clone(m) }]
    setLib(next)
    if (storageRef) storageRef.set('modlib', next)
    host.notify({ kind: 'success', message: '已存入模組庫' })
  }
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' } },
      h('div', { style: { padding: '10px 0 0', width: 380 } }, h(ThoughtBubble, { width: 380, modules: preview, vars: bubbleVars(s, extra) })),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11, ...muted, maxWidth: 260 } },
        h('div', null, '可用變數：', COMMON_VARS, varsHint ? ` ${varsHint}` : ''),
        h('div', null, '最多 6 行、每行 6 個；圖片獨佔一行。內容超出泡泡會自動縮小。'),
        h(Button, { size: 'xs', variant: 'outline', onClick: () => setRoll(r => r + 1) }, '重抽隨機內容')
      )
    ),
    mods.map((m, i) =>
      h(ModuleCard, {
        key: i,
        m,
        canUp: i > 0,
        canDown: i < mods.length - 1,
        onChange: nm => update(i, nm),
        onRemove: () => onChange(mods.filter((x, j) => j !== i)),
        onMove: d => move(i, d),
        onDup: () => onChange([...mods.slice(0, i + 1), clone(m), ...mods.slice(i + 1)]),
        onSaveLib: () => saveLib(m)
      })
    ),
    h(
      'div',
      { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h(
        'select',
        {
          value: '',
          onChange: e => {
            const t = MODULE_TYPES.find(x => x[0] === e.target.value)
            if (t) onChange([...mods, t[2]()])
          },
          style: fieldStyle
        },
        h('option', { value: '' }, '＋ 新增模組…'),
        MODULE_TYPES.map(([k, l]) => h('option', { key: k, value: k }, l))
      ),
      lib.length
        ? h(
            'select',
            {
              value: '',
              onChange: e => {
                const it = lib[Number(e.target.value)]
                if (it) onChange([...mods, clone(it.m)])
              },
              style: fieldStyle
            },
            h('option', { value: '' }, '＋ 從模組庫加入…'),
            lib.map((it, i) => h('option', { key: i, value: i }, it.name))
          )
        : null,
      lib.length
        ? h(
            'button',
            {
              type: 'button',
              onClick: () => {
                setLib([])
                if (storageRef) storageRef.set('modlib', [])
              },
              style: { all: 'unset', cursor: 'pointer', fontSize: 11, ...muted }
            },
            `清空模組庫（${lib.length}）`
          )
        : null
    )
  )
}

function GalleryManager() {
  const gallery = useValue($gallery)
  const assets = useValue($assets)
  const fileRef = useRef(null)
  const save = next => {
    try {
      if (storageRef) storageRef.set('gallery', next)
      $gallery.set(next)
    } catch {
      host.notify({ kind: 'error', message: '圖庫太大，存不下來了，先刪幾張吧' })
    }
  }
  const upload = e => {
    const file = e.target.files && e.target.files[0]
    e.target.value = ''
    if (!file) return
    readImageFile(file, 320, url => save([...(gallery || []), { id: `bimg_${Date.now().toString(36)}`, name: file.name.replace(/\.[^.]+$/, '').slice(0, 24), url }]))
  }
  return h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' } },
    allImages(gallery).map(im =>
      h(
        'div',
        { key: im.id, style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, fontSize: 11, width: 72 } },
        h('img', { src: imgUrlOf(im.id, assets, gallery) || undefined, alt: '', style: { width: 64, height: 64, objectFit: 'contain', borderRadius: 6, border: '1px solid var(--ui-stroke-tertiary)' } }),
        h('span', { style: { ...muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 72 } }, im.name),
        im.id.startsWith('bimg_') && !BUILTIN_IMGS.find(b => b.id === im.id)
          ? h('button', { type: 'button', onClick: () => save(gallery.filter(x => x.id !== im.id)), style: { all: 'unset', cursor: 'pointer', fontSize: 11, color: 'var(--ui-red)' } }, '刪除')
          : h('span', { style: { fontSize: 11, ...muted } }, '內建')
      )
    ),
    h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/gif,image/webp,image/jpeg', style: { display: 'none' }, onChange: upload }),
    h(Button, { size: 'xs', variant: 'outline', onClick: () => fileRef.current && fileRef.current.click() }, '上傳圖片')
  )
}

function BubbleEditorPage() {
  const prefs = useValue($prefs) || PREF_DEFAULTS
  const initial = () => ({
    items: clone(prefs.bubbleItems && prefs.bubbleItems.length ? prefs.bubbleItems : DEFAULT_ITEMS),
    events: clone({ ...DEFAULT_EVENT_BUBBLES, ...(prefs.eventBubbles || {}) }),
    advanceOnTap: !!prefs.advanceOnTap
  })
  const [draft, setDraft] = useState(initial)
  const [sel, setSel] = useState({ kind: 'seq', i: 0, opt: 0 })
  const [dirty, setDirty] = useState(false)
  const edit = fn => {
    setDraft(d => fn(clone(d)))
    setDirty(true)
  }
  const items = draft.items
  const cur = sel.kind === 'seq' ? items[sel.i] : null

  const itemLabel = (it, i) => `${i === 0 ? '首次點擊泡' : `第 ${i} 次點擊`} · ${it.kind === 'choice' ? `並列 ${(it.options || []).length} 選 1` : `${(it.modules || []).length} 個模組`}`
  const sideBtn = (active, label, onClick, key) =>
    h(
      'button',
      {
        key,
        type: 'button',
        onClick,
        style: {
          all: 'unset', cursor: 'pointer', padding: '6px 10px', borderRadius: 6, fontSize: 12,
          background: active ? 'var(--ui-row-active-background, var(--ui-stroke-tertiary))' : 'transparent', fontWeight: active ? 600 : 400
        }
      },
      label
    )

  let editor = null
  if (sel.kind === 'event') {
    const meta = EVENT_META[sel.key]
    editor = h(ModulesEditor, {
      modules: draft.events[sel.key],
      extra: meta.sample,
      varsHint: meta.vars,
      onChange: mods => edit(d => ((d.events[sel.key] = mods), d))
    })
  } else if (cur && cur.kind === 'choice') {
    const opts = cur.options || []
    const oi = Math.min(sel.opt, Math.max(0, opts.length - 1))
    const opt = opts[oi]
    editor = h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h(
        'div',
        { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
        opts.map((o, k) =>
          h(
            'span',
            { key: k, style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 6px', borderRadius: 6, border: `1px solid ${k === oi ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)'}` } },
            h('button', { type: 'button', onClick: () => setSel({ ...sel, opt: k }), style: { all: 'unset', cursor: 'pointer', fontSize: 12, fontWeight: k === oi ? 600 : 400 } }, String.fromCharCode(65 + k)),
            h('input', {
              type: 'number', min: 0, step: 1, value: o.w, title: '權重',
              onChange: e => edit(d => ((d.items[sel.i].options[k].w = Number(e.target.value)), d)),
              style: { ...fieldStyle, width: 48 }
            }),
            opts.length > 1
              ? h('button', { type: 'button', onClick: () => (edit(d => (d.items[sel.i].options.splice(k, 1), d)), setSel({ ...sel, opt: 0 })), style: { all: 'unset', cursor: 'pointer', fontSize: 11, ...muted } }, '✕')
              : null
          )
        ),
        h(Button, { size: 'xs', variant: 'outline', onClick: () => edit(d => (d.items[sel.i].options.push({ w: 1, item: { kind: 'custom', modules: [MODULE_TYPES[0][2]()] } }), d)) }, '＋ 並列一個'),
        h('span', { style: { fontSize: 11, ...muted } }, '每次輪到這一項時，按權重抽其中一個顯示')
      ),
      opt
        ? h(ModulesEditor, {
            key: `${sel.i}-${oi}`,
            modules: opt.item.modules,
            onChange: mods => edit(d => ((d.items[sel.i].options[oi].item = { kind: 'custom', modules: mods }), d))
          })
        : null
    )
  } else if (cur) {
    editor = h(ModulesEditor, { key: sel.i, modules: cur.modules, onChange: mods => edit(d => ((d.items[sel.i] = { kind: 'custom', modules: mods }), d)) })
  }

  const moveItem = d => {
    const j = sel.i + d
    if (j < 0 || j >= items.length) return
    edit(x => {
      const [it] = x.items.splice(sel.i, 1)
      x.items.splice(j, 0, it)
      return x
    })
    setSel({ ...sel, i: j })
  }

  return h(
    'div',
    { style: { height: '100%', overflow: 'auto' } },
    h(
      'div',
      { style: { maxWidth: 1080, margin: '0 auto', padding: '20px 20px 40px', display: 'flex', flexDirection: 'column', gap: 14 } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('div', { style: { fontSize: 18, fontWeight: 600, flex: 1 } }, '自訂泡泡', dirty ? h('span', { style: { fontSize: 12, color: 'var(--ui-orange)', marginLeft: 8 } }, '● 尚未儲存') : null),
        h(Button, { size: 'sm', variant: 'outline', onClick: () => host.navigate(ROUTE) }, '回用量記錄'),
        h(
          Button,
          {
            size: 'sm',
            variant: 'outline',
            onClick: () => {
              setDraft({ items: clone(DEFAULT_ITEMS), events: clone(DEFAULT_EVENT_BUBBLES), advanceOnTap: false })
              setSel({ kind: 'seq', i: 0, opt: 0 })
              setDirty(true)
            }
          },
          '恢復預設'
        ),
        h(Button, { size: 'sm', variant: 'outline', disabled: !dirty, onClick: () => (setDraft(initial()), setDirty(false)) }, '取消'),
        h(
          Button,
          {
            size: 'sm',
            disabled: !dirty,
            onClick: () => {
              // 存不進去（儲存空間滿）時 setPrefs 已經提醒，這裡保留「尚未儲存」讓使用者知道
              if (!setPrefs({ bubbleItems: draft.items, eventBubbles: draft.events, advanceOnTap: draft.advanceOnTap })) return
              setDirty(false)
              host.notify({ kind: 'success', message: '泡泡已儲存' })
            }
          },
          '儲存'
        )
      ),
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '220px 1fr', gap: 16, alignItems: 'start' } },
        h(
          'div',
          { style: { ...card, display: 'flex', flexDirection: 'column', gap: 2, position: 'sticky', top: 0 } },
          h('div', { style: { fontSize: 11, ...muted, padding: '2px 10px 4px' } }, '點擊序列'),
          items.map((it, i) => sideBtn(sel.kind === 'seq' && sel.i === i, itemLabel(it, i), () => setSel({ kind: 'seq', i, opt: 0 }), `s${i}`)),
          h(
            'div',
            { style: { display: 'flex', gap: 4, flexWrap: 'wrap', padding: '6px 6px 2px' } },
            h(Button, { size: 'xs', variant: 'outline', onClick: () => (edit(d => (d.items.push({ kind: 'custom', modules: [MODULE_TYPES[0][2]()] }), d)), setSel({ kind: 'seq', i: items.length, opt: 0 })) }, '＋ 泡泡'),
            h(
              Button,
              {
                size: 'xs',
                variant: 'outline',
                onClick: () => (
                  edit(d => (d.items.push({ kind: 'choice', options: [{ w: 1, item: { kind: 'custom', modules: [MODULE_TYPES[0][2]()] } }, { w: 1, item: { kind: 'custom', modules: [MODULE_TYPES[0][2]()] } }] }), d)),
                  setSel({ kind: 'seq', i: items.length, opt: 0 })
                )
              },
              '＋ 並列 A/B'
            )
          ),
          sel.kind === 'seq'
            ? h(
                'div',
                { style: { display: 'flex', gap: 4, padding: '2px 6px 6px' } },
                h(Button, { size: 'xs', variant: 'outline', disabled: sel.i === 0, onClick: () => moveItem(-1) }, '上移'),
                h(Button, { size: 'xs', variant: 'outline', disabled: sel.i >= items.length - 1, onClick: () => moveItem(1) }, '下移'),
                h(Button, { size: 'xs', variant: 'outline', disabled: items.length <= 1, onClick: () => (edit(d => (d.items.splice(sel.i, 1), d)), setSel({ kind: 'seq', i: Math.max(0, sel.i - 1), opt: 0 })) }, '刪除')
              )
            : null,
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '4px 10px' } },
            h('input', { type: 'checkbox', checked: draft.advanceOnTap, onChange: e => edit(d => ((d.advanceOnTap = e.target.checked), d)) }),
            '點按角色推進隊列'
          ),
          h('div', { style: { fontSize: 11, ...muted, padding: '0 10px 6px' } }, draft.advanceOnTap ? '點一下角色往後一項，最後一項再點收起。' : '點角色 = 首次點擊泡；點泡泡 = 往後一項。'),
          h('div', { style: { fontSize: 11, ...muted, padding: '8px 10px 4px', borderTop: '1px solid var(--ui-stroke-tertiary)' } }, '事件泡泡'),
          Object.entries(EVENT_META).map(([k, meta]) => sideBtn(sel.kind === 'event' && sel.key === k, meta.label, () => setSel({ kind: 'event', key: k }), `e${k}`))
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
          h('div', { style: card }, editor),
          h('div', { style: card }, h('div', { style: { fontWeight: 600, marginBottom: 8 } }, '泡泡圖庫'), h(GalleryManager))
        )
      )
    )
  )
}

// ===== 註冊 =====
export default {
  id: ID,
  name: 'DeepSeek 小鯨魚',
  register(ctx) {
    let timer = null
    let inflight = null

    const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
    const onceToday = (key, fn) => {
      const k = `alerted.${key}`
      if (ctx.storage.get(k, '') === today()) return
      ctx.storage.set(k, today())
      fn()
    }
    storageRef = ctx.storage
    restRef = ctx.rest
    osRef = ctx.os
    $gallery.set(ctx.storage.get('gallery', []))
    $roles.set(ctx.storage.get('roles', []))
    $prefs.set({ ...PREF_DEFAULTS, ...ctx.storage.get('widget', {}) })
    // 一次性：已存的事件泡泡把寫死的 ¥ 換成 {cur}，美元帳戶才會顯示 $
    if (!ctx.storage.get('curVarMigrated', false)) {
      const ev = $prefs.get().eventBubbles
      if (ev) {
        const fix = t => String(t).replace(/¥\s?\{(cost|below|amount)\}/g, (all, k) => (all.includes(' ') ? `{cur} {${k}}` : `{cur}{${k}}`))
        const next = Object.fromEntries(Object.entries(ev).map(([k, mods]) => [k, (mods || []).map(m => (typeof m.text === 'string' ? { ...m, text: fix(m.text) } : m))]))
        setPrefs({ eventBubbles: next })
      }
      ctx.storage.set('curVarMigrated', true)
    }
    // 一次性：已存的自訂序列也刪掉超過 16 字的長句（之後在編輯器裡自己加的長句不再動）
    if (!ctx.storage.get('trimmedLongLines', false)) {
      const saved = $prefs.get().bubbleItems
      if (saved && saved.length) setPrefs({ bubbleItems: saved.map(trimLongLines) })
      ctx.storage.set('trimmedLongLines', true)
    }
    // 舊版只有一張「自訂圖片」：搬進角色圖庫
    const legacyImg = ctx.storage.get('customImg', null)
    if (legacyImg) {
      if (!$roles.get().length && saveRoles([{ id: 'role_legacy', name: '自訂圖片', url: legacyImg }]) && $prefs.get().character === 'custom') setPrefs({ character: 'role_legacy' })
      ctx.storage.remove('customImg')
    }

    // 浮動 DS 娘在畫面上就由她冒泡；她被隱藏時退回 Hermes 寵物泡泡 / 提示訊息
    // event：'turn' | 'low' | 'budget'，內容用「編輯泡泡」裡的事件泡泡（沒改過就用原版預設）
    const say = (text, opts, event, extra) => {
      const prefs = $prefs.get() || PREF_DEFAULTS
      if (prefs.visible && event) {
        const mods = (prefs.eventBubbles && prefs.eventBubbles[event]) || DEFAULT_EVENT_BUBBLES[event]
        return $bubbleReq.set({ mode: event, modules: resolveItem({ kind: 'custom', modules: mods }, event), extra, ttl: opts.ttlMs, reqId: opts.reqId, at: Date.now() })
      }
      if (ctx.pet.visible.get()) ctx.pet.say(text, opts)
      else host.notify({ kind: opts.tone === 'error' ? 'warning' : 'info', message: text })
    }

    const checkAlerts = s => {
      const { low_balance_warn: warn, daily_budget: budget } = s.settings
      if (s.balance.ok && warn > 0 && s.balance.total < warn)
        onceToday('lowBalance', () => {
          say(`DeepSeek 餘額只剩 ${cny(s.balance.total)}，該儲值了`, { id: 'low', tone: 'error', ttlMs: 15000 }, 'low', { below: Number(warn).toFixed(2), balance: s.balance.total.toFixed(2) })
          ctx.os.notify({ title: 'DeepSeek 餘額不足', body: `餘額 ${cny(s.balance.total)}，低於預警 ${cny(warn)}`, activate: ROUTE })
        })
      if (budget > 0 && s.usage.today.cost >= budget)
        onceToday('budget', () =>
          say(`今日已用 ${cny(s.usage.today.cost)}，超過預算 ${cny(budget)}`, { id: 'budget', tone: 'wait', ttlMs: 15000 }, 'budget', { amount: Number(budget).toFixed(2), spent: s.usage.today.cost.toFixed(2) })
        )
    }

    const schedule = () => {
      if (timer) timer()
      const sec = ($state.get() && $state.get().settings.refresh_seconds) || 60
      timer = ctx.setTimeout(() => refresh(false), sec * 1000)
    }

    const refresh = force => {
      if (inflight && !force) return inflight
      inflight = ctx
        .rest(`/state${force ? '?force=true' : ''}`)
        .then(s => {
          curSym = symOf((s.usage && s.usage.currency) || (s.balance && s.balance.currency))
          $state.set(s)
          $error.set(null)
          checkAlerts(s)
          loadAssets()
        })
        .catch(e => $error.set(String((e && e.message) || e)))
        .finally(() => {
          inflight = null
          schedule()
        })
      return inflight
    }

    let usageDebounce = null
    ctx.onEvent(EV('usage.recorded'), () => {
      if (usageDebounce) usageDebounce()
      usageDebounce = ctx.setTimeout(() => refresh(false), 1500)
    })
    // 本輪消耗、提問／授權會同時走「廣播」與「帳本 + /pulse 輪詢」兩條路（插件跑在隔離
    // process 時廣播可能到不了 Desktop）。兩條路帶同一個 seq，處理過的就跳過。
    const handledSeqs = new Set()
    let pulseSeq = null // null = 還沒對齊；第一次輪詢只對齊 seq，不重播舊的每輪消耗
    const firstTime = seq => {
      if (seq === undefined || seq === null) return true
      if (handledSeqs.has(seq)) return false
      handledSeqs.add(seq)
      if (handledSeqs.size > 200) handledSeqs.delete(handledSeqs.values().next().value)
      return true
    }
    const onTurnCost = payload => {
      const s = $state.get()
      if (s && !s.settings.turn_cost_bubble) return
      const ttl = ((s && s.settings.turn_cost_seconds) || 8) * 1000
      const p = payload || {}
      const cost = Number(p.cost) || 0
      say(`本輪消耗 ${cnyFine(p.cost)} · ${tok(p.tokens)} tokens${p.peak ? '（高峰價）' : ''}`, { id: 'turn', ttlMs: ttl }, 'turn', {
        cost: cost > 0 && cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2),
        tokens: tok(p.tokens)
      })
    }
    // 提問／授權等待：同一個 request 只響一次（重新整理 / 熱重載也不會再響）
    const seenWaits = () => ctx.storage.get('waitSeen', [])
    const sessionTitle = async sid => {
      if (!sid) return '當前對話'
      try {
        const r = await Promise.race([host.request('session.title', { session_id: sid }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))])
        return (r && r.title) || '當前對話'
      } catch {
        return '當前對話'
      }
    }
    const onWaitRequest = async payload => {
      const p = payload || {}
      const prefs = $prefs.get() || PREF_DEFAULTS
      const kind = p.kind === 'ask' ? 'ask' : 'approval'
      if ((kind === 'ask' && !prefs.waitAsk) || (kind === 'approval' && !prefs.waitApproval)) return
      const seen = seenWaits()
      if (p.request_id && seen.includes(p.request_id)) return
      ctx.storage.set('waitSeen', [...seen, p.request_id].slice(-50))
      const session = p.session_title || (await sessionTitle(p.session_id))
      const s = $state.get()
      if (prefs.waitSound) void playAssetSound(kind === 'ask' ? 'ask' : 'approve', s ? s.settings.press_volume : 0.6)
      say(`${session}：${kind === 'ask' ? '正在等待你回答' : '正在等待你授權'}`, { id: kind, tone: 'wait', ttlMs: 120000, reqId: p.request_id }, kind, {
        session,
        question: String(p.prompt || '').slice(0, 60)
      })
    }
    const onWaitResolved = payload => {
      const id = payload && payload.request_id
      if (id) $bubbleReq.set({ close: id, at: Date.now() })
      ctx.pet.clear('ask')
      ctx.pet.clear('approval')
    }
    const HANDLERS = { 'turn.cost': onTurnCost, 'wait.request': onWaitRequest, 'wait.resolved': onWaitResolved }
    for (const [type, fn] of Object.entries(HANDLERS)) ctx.onEvent(EV(type), ({ payload }) => firstTime(payload && payload.seq) && fn(payload))

    const pulse = () =>
      ctx
        .rest(`/pulse?after=${pulseSeq || 0}`)
        .then(r => {
          const now = Date.now() / 1000
          for (const e of r.events || []) {
            if (!HANDLERS[e.type] || !firstTime(e.seq)) continue
            // 剛啟動對齊時只補「還沒回答、2 分鐘內」的提問／授權；舊的每輪消耗不重播
            if (pulseSeq === null && (e.type !== 'wait.request' || now - e.ts > 120)) continue
            HANDLERS[e.type]({ ...e.payload, seq: e.seq })
          }
          pulseSeq = r.seq || 0
        })
        .catch(() => {})
    pulse()
    ctx.setInterval(pulse, 4000)

    // 外觀選單的「測試提醒」：不經 Agent，直接走一次完整的提醒流程（泡泡 + 提示音 + 自動收起）
    testHooksRef = {
      wait: kind => {
        const id = `test-${Date.now()}`
        void onWaitRequest({ kind, request_id: id, session_title: '測試對話', prompt: kind === 'ask' ? '要用哪個方案？' : 'rm -rf build' })
        ctx.setTimeout(() => onWaitResolved({ request_id: id }), 6000)
      },
      turn: () => onTurnCost({ cost: 0.0123, tokens: 12345, peak: false })
    }
    ctx.onEvent(EV('settings.changed'), () => refresh(false))
    ctx.onEvent('gateway.ready', () => refresh(false))

    // 素材只抓一次；gateway 還沒就緒時失敗，之後每次成功刷新都會補抓
    const loadAssets = () => {
      // 素材第一次用到時才從原作者倉庫下載；沒網路時拿到的是空的，下次刷新再試
      const have = $assets.get()
      if (!have || !have.dsniang)
        ctx
          .rest('/assets')
          .then(a => {
            $assets.set(a)
            $whale.set(a.whale)
          })
          .catch(() => {})
    }
    loadAssets()
    refresh(false)
    ctx.onDispose(() => {
      $state.set(null)
      $error.set(null)
      $assets.set(null)
      $bubbleReq.set(null)
      storageRef = null
      restRef = null
      osRef = null
      testHooksRef = null
    })
    const toggleWidget = () => setPrefs({ visible: !($prefs.get() || PREF_DEFAULTS).visible })

    ctx.registerMany([
      {
        id: 'chip',
        area: STATUSBAR_AREAS.right,
        order: 115,
        data: {
          id: 'deepseek-whale',
          title: 'DeepSeek 小鯨魚',
          label: h(ChipLabel),
          icon: h(WhaleIcon, { size: 14 }),
          variant: 'menu',
          menuAlign: 'end',
          menuContent: close => h(ChipMenu, { close, refresh })
        }
      },
      // 浮動挂件掛在狀態列左側的常駐槽位（不佔寬度，靠 position:fixed 浮出來）
      { id: 'floating', area: STATUSBAR_AREAS.left, order: 9999, render: () => h(FloatingWhale, { refresh }) },
      {
        id: 'toggle',
        area: PALETTE_AREA,
        data: { id: 'deepseek-whale.toggle', label: '小鯨魚：顯示／隱藏浮動小鯨魚', keywords: ['deepseek', 'whale', 'widget', '挂件', '浮動'], run: toggleWidget }
      },
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => h(WhalePage, { ctx, refresh }) },
      { id: 'editor', area: ROUTES_AREA, data: { path: EDITOR_ROUTE }, render: () => h(BubbleEditorPage) },
      {
        id: 'open-editor',
        area: PALETTE_AREA,
        data: { id: 'deepseek-whale.editor', label: '小鯨魚：編輯泡泡內容', keywords: ['deepseek', 'whale', 'bubble', '泡泡', '台詞'], run: () => host.navigate(EDITOR_ROUTE) }
      },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: '小鯨魚記帳', codicon: 'credit-card' } },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: { id: 'deepseek-whale.open', label: '小鯨魚：開啟用量記錄', keywords: ['deepseek', 'balance', 'whale', '餘額'], run: () => host.navigate(ROUTE) }
      },
      {
        id: 'refresh',
        area: PALETTE_AREA,
        data: {
          id: 'deepseek-whale.refresh',
          label: '小鯨魚：刷新 DeepSeek 餘額',
          keywords: ['deepseek', 'balance', 'refresh', '餘額'],
          run: () =>
            refresh(true).then(() => {
              const s = $state.get()
              if (s) say(s.balance.ok ? `DeepSeek 餘額 ${cny(s.balance.total)} · 今日 ${cny(s.usage.today.cost)}` : `餘額查詢失敗：${s.balance.error}`, { id: 'balance', ttlMs: 8000 })
            })
        }
      }
    ])
  }
}
