/**
 * Startale GM (Daily Check-In) — единый модуль.
 *
 * Flow:
 *  1. EOA → privateKeyToAccount → owner для browser inject.
 *  2. Прокси для API + браузера.
 *  3. Portal mapping → SA address (если нет → skipped).
 *  4. eth_getCode(SA) — должен быть deployed (если нет → skipped).
 *  5. On-chain DailyCheckIn.hasCheckedInToday(SA) → если true → skipped.
 *  6. Portal bonus-dapp → quests[0] (ИНФОРМАТИВНО, не блокирует: 10/10 и not-found
 *     не скипают, errors → warn; GM делается всегда когда on-chain позволяет).
 *  7. Sleep 0.4-1.5s (anti-burst).
 *  8. Patchright Chromium launch с tempProfile + прокси, EIP-1193 wallet inject,
 *     click "Send GM back" на app.startale.com. Если Connect-кнопка не появилась
 *     за 30s (или другой browser/proxy-сбой) — закрываем браузер, удаляем
 *     tempProfile и повторяем с новым случайным прокси, до 5 попыток.
 *  9. Polling on-chain hasCheckedInToday(SA) — финальный признак успеха.
 * 10. Cleanup tempProfile.
 *
 * НЕ ИСПОЛЬЗУЕТ bundler/paymaster/UserOp напрямую — всю эту логику делает
 * сам frontend app.startale.com после нашего Connect + SIWE (через
 * инжектированный EIP-1193 wallet, который подписывает на Node-сайде).
 *
 * Patchright vs Camoufox: Camoufox (Firefox-based) страдал от Xray-wrapper
 * ошибки "Permission denied to access property 'info'" при чтении
 * EIP-6963 announce-event'а DynamicAuth-виджетом + не мог корректно
 * загрузить React-bundle Vite через прокси. Patchright (Chromium со стелс-
 * патчами kaliiiiiiiiii) свободен от обеих проблем.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { chromium, type BrowserContext, type Page } from 'patchright'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import {
  parseAbi,
  type Address,
  type Hex,
  type PublicClient
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { logger } from '../logger.js'
import { ProxyManager, type ProxyConfig } from '../proxy-manager.js'
import { rpcManager, soneiumChain } from '../rpc-manager.js'

// ============================================================
// CONSTANTS
// ============================================================

/** Soneium portal — mapping EOA → SmartAccount(s) и quest progress. */
const SONEIUM_PORTAL_API = 'https://portal.soneium.org/api'

/** Origin для CF-friendly headers (browser-like). */
const STARTALE_ORIGIN = 'https://app.startale.com'

/**
 * GM-контракт на Soneium (DailyCheckin, verified).
 *
 * Source: https://soneium.blockscout.com/address/0x0B9f730bF4C1Bf1c0D5B548556a239d5eC0A1D3e
 * ABI: `function hasCheckedInToday(address) view returns (bool)`.
 *
 * Этот же контракт раньше использовался для прямой отправки `gm()` через
 * UserOp (см. git history). Сейчас тех. UserOp-логика заменена на browser-flow,
 * а контракт нужен только для on-chain idempotency check.
 */
const GM_CONTRACT_ADDRESS: Address = '0x0B9f730bF4C1Bf1c0D5B548556a239d5eC0A1D3e'

/** dappId квеста Startale в Soneium S10 (как в startale-invite.ts). */
const QUEST_DAPP_ID = 'startale_10'

/** Индекс subtask "Send Daily GM" в quests массиве. 0 = GM, 1 = Invite. */
const QUEST_INDEX_GM = 0

const HTTP_TIMEOUT_MS = 60_000
const HTTP_MAX_ATTEMPTS = 8

const PORTAL_RETRY_ATTEMPTS = 5
const PORTAL_RETRY_DELAY_MS = 3_000

/** Защита от parallel-double-call: пауза перед запуском браузера. */
const PRE_BROWSER_PAUSE_MIN_MS = 400
const PRE_BROWSER_PAUSE_MAX_MS = 1_500

/** URL приложения для browser-flow. */
const STARTALE_URL = 'https://app.startale.com/'

/**
 * Селектор кнопки GM. Точное содержимое из DOM:
 *   <span class="whitespace-nowrap">Send GM back</span>
 *
 * Сматчиваем button-родителя через `:has(span)` — в Tailwind-разметке
 * Startale текст всегда в span. Если кнопки нет — модуль скипает.
 */
const SEND_GM_TEXT = 'Send GM back'

/** Сколько ждём появления кнопки после загрузки страницы (после auth). */
const SEND_GM_WAIT_MS = 90_000

/** Сколько ждём появления Connect/Login кнопки на главной. */
const CONNECT_BUTTON_WAIT_MS = 30_000

/** Сколько ждём подтверждения on-chain после клика. */
const ON_CHAIN_CONFIRM_TIMEOUT_MS = 4 * 60_000
const ON_CHAIN_POLL_INTERVAL_MS = 5_000

/**
 * Сколько раз пытаемся прогнать browser-flow с разными прокси прежде чем
 * сдаться. Если за CONNECT_BUTTON_WAIT_MS не появилась Connect-кнопка (или
 * сломалась другая browser/proxy-операция), полностью закрываем контекст,
 * удаляем tempProfile и запускаем новый браузер с другим случайным прокси.
 *
 * НЕ ретраим только в одном случае: на UserOp-confirm timeout — там GM уже
 * улетел через бандлер, повторный клик создаст дубликат и поймает
 * AlreadyCheckedInToday revert (см. isOnChainConfirmFailure).
 */
const BROWSER_FLOW_MAX_ATTEMPTS = 5

/** Пауза между retry-попытками browser-flow (anti-burst для нового прокси). */
const BROWSER_FLOW_RETRY_DELAY_MS = 1_000

/** Soneium chainId (1868) в hex — для wallet inject. */
const CHAIN_ID_HEX = '0x74c'
const NETWORK_VERSION = '1868'

// ============================================================
// HTTP HELPERS (undici + ProxyAgent — паттерн startale-invite)
// ============================================================

const USER_AGENTS: readonly string[] = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0'
]

function pickRandomUserAgent (): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)]!
}

function sleep (ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function randomBetween (minMs: number, maxMs: number): number {
  return Math.floor(minMs + Math.random() * (maxMs - minMs))
}

/**
 * Многострочные сообщения Playwright (особенно `locator.waitFor: Timeout ...`
 * + "Call log:" блок со списком локаторов) загаживают консоль "полотном"
 * непригодной для глаза диагностики. Эта функция оставляет только первую
 * непустую строку — её достаточно чтобы понять что произошло, а полный
 * stack/call-log всё равно идёт в Playwright trace, если он включён.
 *
 * Применяем во всех throw-сайтах и при формировании `error` для
 * `RunBrowserGmFlowResult`, чтобы threadResult/logger.warn выводили одну
 * аккуратную строку, а не паркет.
 */
function firstLine (s: string): string {
  for (const line of s.split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * true только для ошибок вида "On-chain GM не подтверждён за ...s" —
 * это означает что мы УЖЕ кликнули "Send GM back" и UserOp улетел в
 * бандлер, но за окно polling'а транзакция не успела зафинализиться.
 * Ретраить такое нельзя: повторный клик в новом браузере создаст вторую
 * UserOp, которая упадёт в AlreadyCheckedInToday revert (паймастер
 * заплатит зря). Безопасный путь — вернуть failure и пусть runner идёт
 * на следующий кошелёк.
 *
 * Все остальные ошибки browser-flow (Connect-кнопка / Auth flow /
 * net::ERR_* / page.goto timeout / Send GM disabled) трактуем как
 * proxy/load issue и ретраим.
 */
function isOnChainConfirmFailure (error: string | undefined): boolean {
  if (!error) return false
  return /^On-chain GM не подтверждён/i.test(error)
}

class HttpResponseError extends Error {
  response: { status: number, data: unknown, headers: Record<string, string> }
  constructor (status: number, data: unknown, headers: Record<string, string>, message: string) {
    super(message)
    this.name = 'HttpResponseError'
    this.response = { status, data, headers }
  }
}

async function parseBodySafe (resp: Awaited<ReturnType<typeof undiciFetch>>): Promise<unknown> {
  const text = await resp.text()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function headersToObject (h: Awaited<ReturnType<typeof undiciFetch>>['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  h.forEach((v, k) => { out[k.toLowerCase()] = v })
  return out
}

/**
 * Backoff для 429/5xx — startale-invite-совместимая логика.
 */
function computeBackoffMs (status: number, retryAfterHeader: string | undefined, attempt: number): number {
  if (status === 429) {
    if (retryAfterHeader) {
      const ra = parseFloat(retryAfterHeader)
      if (Number.isFinite(ra) && ra > 0) return Math.min(120_000, Math.floor(ra * 1000))
    }
    return Math.min(120_000, 5_000 * Math.pow(2, Math.min(attempt, 5)))
  }
  return Math.min(60_000, 1_000 * Math.pow(2, attempt))
}

interface StartaleGmHttpClient {
  get: <T = unknown>(url: string, opts?: { headers?: Record<string, string> })
    => Promise<{ status: number, data: T }>
  post: <T = unknown>(url: string, body: unknown, opts?: { headers?: Record<string, string> })
    => Promise<{ status: number, data: T }>
  /** Прокси-конфиг или null (если использовался прямой fetch). */
  proxy: ProxyConfig | null
}

/**
 * Создаёт HTTP клиент через undici ProxyAgent + native fetch.
 * Cloudflare на portal.soneium.org часто блокирует axios+https-proxy-agent с
 * 403 client_connect_forbidden_host. undici отправляет CONNECT-туннель с
 * другим TLS fingerprint и проходит фильтр.
 *
 * Используется только для portal-API (/api/profile/mapping и /api/profile/bonus-dapp).
 * Bundler/paymaster теперь не нужны — их роль исполняет browser flow.
 */
function createStartaleGmHttpClient (proxy: ProxyConfig | null): StartaleGmHttpClient {
  const dispatcher = proxy
    ? new ProxyAgent({ uri: `http://${proxy.username}:${proxy.password}@${proxy.host}:${proxy.port}` })
    : undefined
  const ua = pickRandomUserAgent()
  const baseHeaders: Record<string, string> = {
    'User-Agent': ua,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    Origin: STARTALE_ORIGIN,
    Referer: `${STARTALE_ORIGIN}/`,
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    priority: 'u=1, i'
  }

  async function send (
    method: 'GET' | 'POST', url: string, body: unknown, extraHeaders?: Record<string, string>
  ): Promise<{ status: number, data: unknown, headers: Record<string, string> }> {
    let lastStatus = 0
    let lastData: unknown = null
    let lastHeaders: Record<string, string> = {}

    for (let attempt = 0; attempt < HTTP_MAX_ATTEMPTS; attempt++) {
      const init: Parameters<typeof undiciFetch>[1] = {
        method,
        headers: { ...baseHeaders, ...extraHeaders },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      }
      if (dispatcher) init.dispatcher = dispatcher
      if (method === 'POST' && body !== undefined) {
        init.body = JSON.stringify(body)
        init.headers = { ...init.headers, 'Content-Type': 'application/json' }
      }

      let resp: Awaited<ReturnType<typeof undiciFetch>>
      try {
        resp = await undiciFetch(url, init)
      } catch (err) {
        if (attempt < HTTP_MAX_ATTEMPTS - 1) {
          const wait = computeBackoffMs(0, undefined, attempt)
          logger.warn(`[Startale GM] network error ${url}: ${err instanceof Error ? err.message : err} → retry ${(wait / 1000).toFixed(0)}s`)
          await sleep(wait)
          continue
        }
        throw err
      }
      lastStatus = resp.status
      lastData = await parseBodySafe(resp)
      lastHeaders = headersToObject(resp.headers)

      if (lastStatus === 429) {
        const wait = computeBackoffMs(lastStatus, lastHeaders['retry-after'], attempt)
        logger.warn(`[Startale GM] 429 ${url} → ${(wait / 1000).toFixed(0)}s (${attempt + 1}/${HTTP_MAX_ATTEMPTS})`)
        await sleep(wait)
        continue
      }
      if (lastStatus >= 500 && lastStatus < 600 && attempt < HTTP_MAX_ATTEMPTS - 1) {
        const wait = computeBackoffMs(lastStatus, undefined, attempt)
        logger.warn(`[Startale GM] HTTP ${lastStatus} → ${(wait / 1000).toFixed(0)}s`)
        await sleep(wait)
        continue
      }
      return { status: lastStatus, data: lastData, headers: lastHeaders }
    }
    return { status: lastStatus, data: lastData, headers: lastHeaders }
  }

  return {
    get: async <T,>(url: string, opts?: { headers?: Record<string, string> }) => {
      const r = await send('GET', url, undefined, opts?.headers)
      if (r.status >= 400) {
        throw new HttpResponseError(r.status, r.data, r.headers, `GET ${url} failed (${r.status})`)
      }
      return { status: r.status, data: r.data as T }
    },
    post: async <T,>(url: string, body: unknown, opts?: { headers?: Record<string, string> }) => {
      const r = await send('POST', url, body, opts?.headers)
      if (r.status >= 400) {
        throw new HttpResponseError(r.status, r.data, r.headers, `POST ${url} failed (${r.status})`)
      }
      return { status: r.status, data: r.data as T }
    },
    proxy
  }
}

// ============================================================
// PORTAL: EOA → Smart Account mapping
// ============================================================

interface PortalMappingResponse {
  smartAccounts?: string[]
  eoaAccounts?: string[]
  hasSocial?: boolean
  hasPasskey?: boolean
}

/**
 * Парсер ответа portal /api/profile/mapping.
 * Возвращает первый адрес из smartAccounts[] или null если пусто/невалидно.
 */
function parseMappingResponse (raw: unknown): Address | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as PortalMappingResponse
  const arr = obj.smartAccounts
  if (!Array.isArray(arr) || arr.length === 0) return null
  const first = arr[0]
  if (typeof first !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(first)) return null
  return first as Address
}

/**
 * GET portal.soneium.org/api/profile/mapping?eoaAddress=<addr>.
 *
 * Возвращает первый Smart Account адрес или null если у EOA ещё нет SA.
 *
 * Retry до PORTAL_RETRY_ATTEMPTS раз: на КАЖДОЙ попытке вызываем
 * `httpFactory()` чтобы получить НОВЫЙ HTTP-клиент со СВЕЖИМ прокси.
 * Один забаненный Cloudflare IP больше не зафейлит весь модуль.
 */
async function getSmartAccountAddress (
  httpFactory: () => StartaleGmHttpClient,
  eoa: Address
): Promise<Address | null> {
  let lastError = ''
  for (let attempt = 1; attempt <= PORTAL_RETRY_ATTEMPTS; attempt++) {
    try {
      const http = httpFactory()
      const url = `${SONEIUM_PORTAL_API}/profile/mapping?eoaAddress=${eoa}`
      const resp = await http.get(url)
      return parseMappingResponse(resp.data)
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      logger.warn(`[Startale GM] portal mapping #${attempt} (новый прокси): ${lastError}`)
      if (attempt < PORTAL_RETRY_ATTEMPTS) await sleep(PORTAL_RETRY_DELAY_MS)
    }
  }
  throw new Error(`portal mapping failed after ${PORTAL_RETRY_ATTEMPTS} attempts: ${lastError}`)
}

// ============================================================
// PORTAL: Quest progress
// ============================================================

interface BonusDappQuest {
  id: string
  season: number
  quests: Array<{ required: number, completed: number, isDone: boolean }>
}

interface QuestProgress {
  found: boolean
  isDone: boolean
  completed: number
  required: number
}

/**
 * Парсер ответа /api/profile/bonus-dapp. Извлекает quests[QUEST_INDEX_GM]
 * у dapp 'startale_10' (subtask "Send Daily GM").
 *
 * found=false → dapp отсутствует (неактивен в текущей week) → модуль skip.
 */
function parseQuestProgress (
  bonusData: ReadonlyArray<BonusDappQuest>,
  questIndex: number = QUEST_INDEX_GM
): QuestProgress {
  const dapp = bonusData.find(d => d.id === QUEST_DAPP_ID)
  if (!dapp) return { found: false, isDone: false, completed: 0, required: 0 }
  const quest = dapp.quests[questIndex]
  if (!quest) return { found: true, isDone: false, completed: 0, required: 0 }
  return {
    found: true,
    isDone: quest.isDone,
    completed: quest.completed,
    required: quest.required
  }
}

/**
 * GET portal.soneium.org/api/profile/bonus-dapp?address=<eoa>.
 *
 * Ротация прокси per attempt — см. комментарий у `getSmartAccountAddress`.
 */
async function checkPortalProgress (
  httpFactory: () => StartaleGmHttpClient,
  eoa: Address
): Promise<QuestProgress> {
  let lastError = ''
  for (let attempt = 1; attempt <= PORTAL_RETRY_ATTEMPTS; attempt++) {
    try {
      const http = httpFactory()
      const url = `${SONEIUM_PORTAL_API}/profile/bonus-dapp?address=${eoa}`
      const resp = await http.get(url)
      if (!Array.isArray(resp.data)) {
        throw new Error(`Unexpected portal response shape: ${typeof resp.data}`)
      }
      return parseQuestProgress(resp.data as ReadonlyArray<BonusDappQuest>)
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      logger.warn(`[Startale GM] portal bonus-dapp #${attempt} (новый прокси): ${lastError}`)
      if (attempt < PORTAL_RETRY_ATTEMPTS) await sleep(PORTAL_RETRY_DELAY_MS)
    }
  }
  throw new Error(`portal bonus-dapp failed after ${PORTAL_RETRY_ATTEMPTS} attempts: ${lastError}`)
}

// ============================================================
// ON-CHAIN: hasCheckedInToday + helpers
// ============================================================

/**
 * On-chain idempotency check: вернёт `true` если SA уже сделал GM в текущий
 * UTC-день. Используем verified ABI DailyCheckIn:
 *
 *   function hasCheckedInToday(address user) external view returns (bool)
 *
 * Контракт сам считает "сегодня" по `block.timestamp / 1 days`, так что
 * reset в 00:00 UTC. Без этой проверки повторный GM в день revert'нет с
 * AlreadyCheckedInToday() — UserOp пройдёт validateUserOp, но execute
 * revert → success=false, paymaster всё равно заплатит за газ. Лучше
 * скипнуть до отправки.
 *
 * Source: https://soneium.blockscout.com/address/0x0B9f730bF4C1Bf1c0D5B548556a239d5eC0A1D3e?tab=contract
 */
async function hasCheckedInToday (
  publicClient: PublicClient,
  saAddress: Address
): Promise<boolean> {
  const abi = parseAbi(['function hasCheckedInToday(address) view returns (bool)'])
  return await publicClient.readContract({
    address: GM_CONTRACT_ADDRESS,
    abi,
    functionName: 'hasCheckedInToday',
    args: [saAddress]
  }) as boolean
}

// ============================================================
// BROWSER FLOW: INJECTED EIP-1193 / EIP-6963 WALLET
// ============================================================
//
// Browser-flow startale-gm не использует MetaMask-extension, а инжектит в
// страницу синтетический provider, который:
//   1. Анонсирует себя через EIP-6963 (multi-injected provider discovery),
//      чтобы DynamicAuth-виджет на app.startale.com нашёл его в списке
//      кошельков под именем "Soneium Wallet".
//   2. Также сетит `window.ethereum` для legacy-обнаружения.
//   3. На `personal_sign` / `eth_signTypedData_v4` делегирует подпись на
//      Node-сайд через `window.__startaleGmSign` (page.exposeFunction).
//
// Приватный ключ остаётся ТОЛЬКО в Node — в page-context уходит лишь адрес
// EOA. DOM-инспекция страницы не позволит извлечь ключ.

/**
 * Page-side IIFE. `__ADDRESS__` подменяется на адрес EOA при вызове
 * `addInitScript`. Никакой другой подстановки не делаем — payload
 * полностью независим от приватного ключа.
 *
 * Структура:
 *   - provider: EIP-1193-объект с `request(...)` обработкой стандартных
 *     методов; делегация подписи в `window.__startaleGmSign(...)`.
 *   - window.ethereum = provider (legacy)
 *   - dispatchEvent('eip6963:announceProvider') (modern detection)
 *
 * Иконка пустой 1x1 SVG (DynamicAuth требует валидный data URI; пустой
 * base64 валиден и не палится antibot).
 *
 * IIFE загружается в page main world через `<script>` element injection
 * (см. buildWalletInjectScript). В Chromium/patchright addInitScript и
 * без обёртки попадает в main world (CDP `Page.addScriptToEvaluateOnNewDocument`
 * без `worldName`), но `<script>`-инжект сохранён как defense-in-depth —
 * это исторический путь, гарантирующий main-world выполнение в любых
 * conditions, включая жёсткий CSP с nonce (мы подхватываем nonce из
 * `<meta property="csp-nonce">` если он есть).
 */
const WALLET_INJECT_SCRIPT_TEMPLATE = `
(() => {
  const ADDRESS = '__ADDRESS__'
  const CHAIN_ID = '${CHAIN_ID_HEX}'
  const NETWORK_VERSION = '${NETWORK_VERSION}'

  if (window.__startaleGmInjected) return
  window.__startaleGmInjected = true

  const listeners = {
    accountsChanged: [], chainChanged: [], connect: [], disconnect: [], message: []
  }
  const emit = (name, value) => {
    const arr = listeners[name] || []
    for (const cb of arr) {
      try { cb(value) } catch (_) { /* ignore */ }
    }
  }

  // disconnected state на момент инжекта — DynamicAuth не должен думать что
  // мы залогинены автоматически. Подключение произойдёт при первом
  // eth_requestAccounts (user click "Connect Wallet" → "Soneium Wallet").
  let connected = false

  // Текущее состояние, которое отдаём поздним подписчикам (которые подписались
  // ПОСЛЕ нашего emit). DynamicAuth подписывается через provider.on(...) с
  // непредсказуемым таймингом — может зацепиться ДО __startaleGmConnect,
  // может ПОСЛЕ. Чтобы оба сценария работали, в on(...) мы синхронно
  // повторяем emit для нового handler если уже connected.
  let currentChainId = CHAIN_ID
  let currentAccounts = []

  // Глобальный буфер RPC-вызовов (для отладки со стороны Node:
  // page.evaluate("window.__startaleGmReqLog")). Включает все методы
  // провайдера с их params и результатами/ошибками.
  //
  // ВАЖНО: НЕ используем console.warn/log/error для логирования! DynamicAuth
  // SDK интерсептит все console messages и отправляет их на
  // logs.dynamicauth.com. Большой payload получает HTTP 413 (Payload Too Large),
  // и DynamicAuth уходит в retry-loop, блокирующий main thread → React не
  // рендерит кнопки → наш скрипт не может их найти. Поэтому пишем только
  // в внутренний буфер.
  window.__startaleGmReqLog = []
  const REQ_LOG_MAX = 200
  const logReq = (entry) => {
    try {
      const log = window.__startaleGmReqLog
      log.push(entry)
      if (log.length > REQ_LOG_MAX) log.splice(0, log.length - REQ_LOG_MAX)
    } catch (_) { /* ignore */ }
  }

  // Имитирует "user approved connection in wallet popup": помечает provider
  // как connected и эмитит EIP-1193 события. Browser flow вызывает это
  // через page.evaluate сразу после клика "Soneium Wallet" в DynamicAuth modal.
  //
  // Зачем нужно: DynamicAuth для injected wallets делает только
  // eth_accounts (read) после клика wallet-кнопки и ждёт что wallet САМ
  // эмитит accountsChanged/connect (как extension после user approval
  // в popup-е). Без этого Modal висит на "Click connect in your wallet
  // popup" вечно — eth_requestAccounts не вызывается.
  const startaleGmConnect = () => {
    if (connected) return false
    connected = true
    provider.selectedAddress = ADDRESS
    provider._state.isConnected = true
    provider._state.accounts = [ADDRESS]
    currentAccounts = [ADDRESS]
    currentChainId = CHAIN_ID
    logReq({ ts: Date.now(), method: '__startaleGmConnect', stage: 'emit-events' })
    // Эмитим события несколько раз с разными задержками — DynamicAuth
    // подписывается на provider.on(...) с непредсказуемым таймингом
    // (после загрузки privy chunks). Без retry events улетают в пустоту,
    // если subscribe ещё не произошёл.
    const emitAll = () => {
      emit('connect', { chainId: CHAIN_ID })
      emit('chainChanged', CHAIN_ID)
      emit('accountsChanged', [ADDRESS])
    }
    emitAll() // sync emit (для уже-подписанных)
    // Async retry — для тех, кто subscribe'нется в течение 2 секунд
    for (const delay of [50, 150, 400, 1000, 2000]) {
      setTimeout(emitAll, delay)
    }
    return true
  }

  const provider = {
    // НЕ ставим isMetaMask: true — иначе DynamicAuth активирует MetaMask-flow
    // ("Click connect in popup" без вызова eth_requestAccounts).
    isStartaleGmInjected: true,
    chainId: CHAIN_ID,
    networkVersion: NETWORK_VERSION,
    // wallet-mock-style: selectedAddress всегда указывает на наш аккаунт.
    // Это безопасно для не-MetaMask wallet'а — DynamicAuth не делает
    // auto-SIWE на старте, ждёт user click "Soneium Wallet" в modal.
    selectedAddress: ADDRESS,
    _state: { isConnected: true, accounts: [ADDRESS], chainId: CHAIN_ID, isUnlocked: true },
    /** Page-API trigger: имитирует user-approved connection (опц.). */
    __startaleGmConnect: startaleGmConnect,
    request: async (req) => {
      const method = req && req.method
      const params = (req && req.params) || []
      const reqId = Math.random().toString(36).slice(2, 8)
      const ts = Date.now()
      // Сериализуем params безопасно (могут быть functions/circular)
      let paramsStr = ''
      try {
        paramsStr = JSON.stringify(params).slice(0, 300)
      } catch (_) {
        paramsStr = '<unserializable>'
      }
      logReq({ id: reqId, ts, method, params: paramsStr, stage: 'enter' })

      const wrap = (result) => {
        try {
          const r = typeof result === 'string' ? result : JSON.stringify(result)
          logReq({ id: reqId, ts: Date.now(), method, stage: 'ok', result: String(r).slice(0, 300) })
        } catch (_) {
          logReq({ id: reqId, ts: Date.now(), method, stage: 'ok', result: '<unserializable>' })
        }
        return result
      }
      const wrapErr = (err) => {
        logReq({
          id: reqId, ts: Date.now(), method, stage: 'err',
          error: (err && err.message) ? err.message : String(err),
          code: err && err.code
        })
        throw err
      }

      try {
        if (method === 'eth_chainId') return wrap(CHAIN_ID)
        if (method === 'net_version') return wrap(NETWORK_VERSION)
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') {
          // wallet-mock-style: всегда [ADDRESS]. Не-MetaMask EIP-6963 wallet,
          // dApp вызовет eth_requestAccounts → стандартный flow → SIWE.
          // Если первый раз → запускаем connect logic для late-subscribers.
          if (!connected) {
            startaleGmConnect()
          }
          return wrap([ADDRESS])
        }
        if (method === 'wallet_getPermissions' || method === 'wallet_requestPermissions') {
          return wrap([{
            parentCapability: 'eth_accounts',
            caveats: [{ type: 'restrictReturnedAccounts', value: [ADDRESS] }]
          }])
        }
        if (method === 'wallet_revokePermissions') return wrap(null)
        if (method === 'wallet_switchEthereumChain') {
          emit('chainChanged', CHAIN_ID)
          return wrap(null)
        }
        if (method === 'wallet_addEthereumChain') return wrap(null)
        if (method === 'eth_blockNumber') return wrap('0x0')
        if (method === 'personal_sign') {
          const message = params[0]
          const address = params[1]
          const sig = await window.__startaleGmSign({ method: 'personal_sign', message, address })
          return wrap(sig)
        }
        if (
          method === 'eth_signTypedData_v4' ||
          method === 'eth_signTypedData' ||
          method === 'eth_signTypedData_v3'
        ) {
          const address = params[0]
          const typedData = params[1]
          const sig = await window.__startaleGmSign({ method: 'eth_signTypedData_v4', address, typedData })
          return wrap(sig)
        }
        if (method === 'eth_sign') {
          const address = params[0]
          const data = params[1]
          const sig = await window.__startaleGmSign({ method: 'personal_sign', message: data, address })
          return wrap(sig)
        }
        const err = new Error('Method ' + method + ' not supported by injected wallet')
        err.code = 4200
        return wrapErr(err)
      } catch (err) {
        return wrapErr(err)
      }
    },
    on: (eventName, handler) => {
      if (listeners[eventName]) listeners[eventName].push(handler)
      // Late-subscribe sync: если DynamicAuth подписался ПОСЛЕ нашего
      // __startaleGmConnect (т.е. мы уже connected, но он этого не знает),
      // сразу даём ему current state — иначе он висит на "Click connect
      // in your wallet popup".
      if (connected && typeof handler === 'function') {
        setTimeout(() => {
          try {
            if (eventName === 'accountsChanged') handler(currentAccounts)
            else if (eventName === 'chainChanged') handler(currentChainId)
            else if (eventName === 'connect') handler({ chainId: currentChainId })
          } catch (_) { /* ignore */ }
        }, 0)
      }
      return provider
    },
    removeListener: (eventName, handler) => {
      const arr = listeners[eventName]
      if (!arr) return provider
      const i = arr.indexOf(handler)
      if (i >= 0) arr.splice(i, 1)
      return provider
    },
    enable: async () => [ADDRESS],
    isConnected: () => true,
    send: function (method, params) {
      // legacy send: либо строка-метод, либо объект-запрос
      if (typeof method === 'string') return provider.request({ method, params })
      return provider.request(method)
    },
    sendAsync: (req, cb) => {
      provider.request(req).then(
        result => cb(null, { id: req && req.id, jsonrpc: '2.0', result }),
        err => cb(err, null)
      )
    }
  }

  // Сетим window.ethereum (legacy detection — большинство dApps до сих пор смотрит туда)
  try {
    Object.defineProperty(window, 'ethereum', { value: provider, configurable: true, writable: true })
  } catch (_) {
    window.ethereum = provider
  }

  // EIP-6963 announce — DynamicAuth widget использует именно этот канал
  // обнаружения, чтобы показать наш wallet в списке.
  //
  // ВАЖНО: НЕ притворяемся MetaMask! Если name='MetaMask', rdns='io.metamask',
  // isMetaMask=true → DynamicAuth активирует особую MetaMask-логику:
  // "Click connect in your wallet popup" + polling БЕЗ вызова
  // eth_requestAccounts (он ждёт что extension popup сам resolve'нет).
  // Без extension popup'а modal висит вечно. Подход @johanneskares/wallet-mock
  // и других стандартных EIP-6963 mock wallets — представляться как
  // отдельный wallet (например, "Soneium Wallet"), и DynamicAuth тогда
  // делает стандартный flow: eth_requestAccounts → personal_sign → ОК.
  //
  // Object.freeze для info/detail — соответствие EIP-6963 spec
  // (https://eips.ethereum.org/EIPS/eip-6963 §4 — provider info MUST be frozen).
  const detail = Object.freeze({
    info: Object.freeze({
      uuid: 'startale-gm-injected-' + (Math.random().toString(36).slice(2)),
      name: 'Soneium Wallet',
      // Минималистичная пустая SVG-иконка в data URI — ровно столько, чтобы пройти URI-валидацию
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxIiBoZWlnaHQ9IjEiPjwvc3ZnPg==',
      rdns: 'com.startale-gm.wallet'
    }),
    provider
  })
  const announce = () => {
    try {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
    } catch (_) { /* ignore */ }
  }
  window.addEventListener('eip6963:requestProvider', announce)
  announce()

  // НЕ эмитим accountsChanged/connect автоматически — это ломает DynamicAuth:
  // виджет стартует SIWE auto-flow без user gesture, ждёт nonce от API,
  // а sessionToken ещё не проинициализирован и React remount зависает.
  //
  // Пусть DynamicAuth сам вызовет eth_requestAccounts при клике Connect:
  // тогда мы вернём [ADDRESS] и эмитим accountsChanged внутри request handler —
  // это legitimate user-gesture SIWE start, DynamicAuth корректно обрабатывает.
})()
`

/**
 * Запрос на подпись из page-контекста (всегда передаётся через
 * `window.__startaleGmSign(...)`). Дискриминируется по `method`.
 */
interface InjectedSignRequest {
  method: 'personal_sign' | 'eth_signTypedData_v4'
  /** Сообщение для personal_sign (строка или 0x-hex). */
  message?: string
  /** Адрес из вызова DApp (для логов; не валидируем). */
  address?: string
  /** Typed data v4 — либо JSON-строка, либо объект (DynamicAuth шлёт строку). */
  typedData?: unknown
}

interface InjectedSigner {
  /** Адрес EOA, который инжектируется в страницу. */
  address: Address
  /** Обработчик `window.__startaleGmSign` (page.exposeFunction). */
  handle: (req: InjectedSignRequest) => Promise<Hex>
}

/**
 * Создаёт сигнер из приватного ключа. Возвращает обработчик, который
 * можно передать в `page.exposeFunction('__startaleGmSign', handle)`.
 *
 * Поддерживаемые методы:
 *  - `personal_sign`: EIP-191 message signing. `message` может быть
 *    utf-8 строкой или `0x`-hex. Hex автоматически детектируется и
 *    подписывается как raw bytes (точно так же делает MetaMask).
 *  - `eth_signTypedData_v4`: EIP-712 typed data. `typedData` либо
 *    JSON-строка (как шлёт DynamicAuth), либо объект.
 */
function buildInjectedSigner (privateKey: Hex): InjectedSigner & { account: PrivateKeyAccount } {
  const account = privateKeyToAccount(privateKey)
  const isHexString = (s: unknown): s is Hex =>
    typeof s === 'string' && /^0x[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0

  return {
    account,
    address: account.address,
    handle: async (req: InjectedSignRequest): Promise<Hex> => {
      if (req.method === 'personal_sign') {
        const message = req.message ?? ''
        if (typeof message !== 'string') {
          throw new TypeError(`personal_sign: message must be string, got ${typeof message}`)
        }
        if (isHexString(message)) {
          return account.signMessage({ message: { raw: message } })
        }
        return account.signMessage({ message })
      }
      if (req.method === 'eth_signTypedData_v4') {
        let td: unknown = req.typedData
        if (typeof td === 'string') {
          try { td = JSON.parse(td) } catch (err) {
            throw new Error(`eth_signTypedData_v4: invalid JSON typedData (${err instanceof Error ? err.message : err})`)
          }
        }
        if (!td || typeof td !== 'object') {
          throw new TypeError('eth_signTypedData_v4: typedData must be object')
        }
        // viem ожидает {domain, types, primaryType, message} с правильными типами
        return account.signTypedData(td as Parameters<PrivateKeyAccount['signTypedData']>[0])
      }
      throw new Error(`Unsupported sign method: ${(req as InjectedSignRequest).method}`)
    }
  }
}

/**
 * Возвращает финальный JS-сниппет для `addInitScript`. Сам сниппет
 * исполняется в page main world (Patchright Chromium через CDP
 * `Page.addScriptToEvaluateOnNewDocument`), а его задача — впрыснуть
 * `<script>` element с wallet-IIFE в page DOM. IIFE так гарантированно
 * выполняется в page main world.
 *
 * Зачем такая обёртка (defense-in-depth):
 *   - Раньше (Firefox/Camoufox) addInitScript исполнялся в isolated/xray
 *     world, и CustomEvent.detail из `eip6963:announceProvider` приходил
 *     к main-world listener'у DynamicAuth через Xray wrapper → ошибка
 *     "Permission denied to access property 'info'". `<script>`-инжект
 *     обходил это, выполняя IIFE в main world.
 *   - В Chromium addInitScript уже сам в main world, но обёртка стоит
 *     дёшево и страхует от: (a) случайного перехода Patchright на
 *     isolated-world эмиссию, (b) теоретически жёсткой CSP — мы
 *     подхватываем nonce из `<meta property="csp-nonce">` если он есть.
 *
 * Подменяет только `__ADDRESS__` — никаких приватных данных в скрипт не попадает.
 */
function buildWalletInjectScript (address: Address): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`buildWalletInjectScript: invalid address ${address}`)
  }
  const iife = WALLET_INJECT_SCRIPT_TEMPLATE.replace(/__ADDRESS__/g, address)

  // Кодируем IIFE как JS-строковый литерал — никакого риска экранирования,
  // потому что JSON.stringify уже корректно эскейпит ", \, переводы строк.
  const iifeLiteral = JSON.stringify(iife)

  return `(() => {
  const IIFE = ${iifeLiteral};
  const FLAG = '__startaleGmInjectScript';

  const doInject = () => {
    try {
      const root = document.head || document.documentElement;
      if (!root) return false;
      if (document.querySelector('script[data-startale-gm-inject]')) return true;
      const s = document.createElement('script');
      s.setAttribute('data-startale-gm-inject', '1');
      // bypassCSP=true (Patchright launchPersistentContext opt) обычно достаточно,
      // но nonce — дополнительная защита если bypass почему-то не сработал.
      const nonceMeta = document.querySelector('meta[property="csp-nonce"]');
      const nonce = nonceMeta && nonceMeta.getAttribute('content');
      if (nonce) s.setAttribute('nonce', nonce);
      s.textContent = IIFE;
      root.appendChild(s);
      // После append IIFE уже выполнился синхронно — script element можно
      // удалить, window.ethereum / __startaleGmInjected уже выставлены.
      try { s.remove(); } catch (_) { /* ignore */ }
      return true;
    } catch (_) {
      return false;
    }
  };

  if (window[FLAG]) return;
  window[FLAG] = true;

  if (!doInject()) {
    // documentElement ещё не создан — ждём через MutationObserver
    const obs = new MutationObserver(() => {
      if (doInject()) obs.disconnect();
    });
    obs.observe(document, { childList: true, subtree: true });
    // Defense in depth: на случай если MutationObserver не сработал
    document.addEventListener('DOMContentLoaded', doInject, { once: true });
  }
})();
`
}

// ============================================================
// BROWSER FLOW: ENV RESOLUTION
// ============================================================

/**
 * Headless-режим. По умолчанию включён (true). Отключить можно env-переменной
 * `STARTALE_GM_HEADLESS=0` (или `false`) — полезно при отладке когда нужно
 * видеть UI app.startale.com.
 *
 * Patchright README рекомендует headful для максимального стелса, но на
 * практике app.startale.com + DynamicAuth + Privy не делают canvas/WebGL
 * fingerprint-детект, поэтому headless работает без проблем и быстрее.
 */
function resolveHeadless (): boolean {
  const v = process.env['STARTALE_GM_HEADLESS']
  if (v === undefined) return true
  return v !== '0' && v.toLowerCase() !== 'false'
}

/**
 * Какой канал Chromium использовать. По умолчанию — system Chrome
 * (рекомендация patchright для максимального стелса). Если Chrome не
 * установлен, можно переключиться на bundled chromium через env
 * `STARTALE_GM_BROWSER_CHANNEL=chromium`.
 */
function resolveBrowserChannel (): 'chrome' | undefined {
  const v = (process.env['STARTALE_GM_BROWSER_CHANNEL'] ?? '').toLowerCase()
  if (v === 'chromium' || v === 'bundled') return undefined
  return 'chrome'
}

// ============================================================
// BROWSER FLOW: PROXY + ANTI-WEBRTC
// ============================================================

/**
 * Playwright-совместимый proxy-объект для launchPersistentContext.
 * Для портов 1080/1081 используется socks5, иначе http.
 *
 * Логика портов 1080/1081 = SOCKS взята из ProxyManager.createProxyAgents()
 * чтобы поведение было консистентно с остальными модулями.
 */
function buildPlaywrightProxy (proxy: ProxyConfig): {
  server: string, username: string, password: string
} {
  const isSocks = proxy.port === 1080 || proxy.port === 1081
  const scheme = isSocks ? 'socks5' : 'http'
  return {
    server: `${scheme}://${proxy.host}:${proxy.port}`,
    username: proxy.username,
    password: proxy.password
  }
}

/**
 * Init-script, который полностью отключает WebRTC API. Замена
 * Camoufox-овского `block_webrtc: true`. Без этого даже через HTTP-прокси
 * страница может через STUN/TURN получить реальный IP клиента.
 *
 * Стратегия: подменить конструкторы `RTCPeerConnection` /
 * `webkitRTCPeerConnection` на функции, которые при вызове бросают
 * исключение. DataChannel/SessionDescription тоже глушим. Реальная
 * страница (app.startale.com) WebRTC не использует, так что это
 * безопасно. Если в будущем сломается — можно ослабить до
 * `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` через args.
 */
const WEBRTC_BLOCK_SCRIPT = `(() => {
  if (window.__startaleGmWebRtcBlocked) return;
  window.__startaleGmWebRtcBlocked = true;
  const blocked = function () {
    throw new Error('WebRTC disabled by startale-gm anti-leak guard');
  };
  const targets = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'];
  for (const name of targets) {
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        get: () => blocked,
        set: () => { /* ignore */ }
      });
    } catch (_) { /* ignore */ }
  }
  if (navigator && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    try {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('blocked'));
    } catch (_) { /* ignore */ }
  }
})();`

// ============================================================
// BROWSER FLOW: LAUNCH
// ============================================================

interface LaunchBrowserParams {
  proxy: ProxyConfig | null
  /** Опц. для тестов — переопределить tempDir. */
  userDataDirOverride?: string
  headless?: boolean
  /** Опц. — переопределить канал ('chrome' / undefined для bundled chromium). */
  channel?: 'chrome' | undefined
}

interface BrowserLaunchResult {
  context: BrowserContext
  userDataDir: string
  cleanup: () => Promise<void>
}

/**
 * Запускает Patchright Chromium в persistent-режиме с временным профилем.
 * Профиль удаляется в `cleanup()`.
 *
 * Используем `chromium.launchPersistentContext` (не launch+newContext) —
 * patchright-стелс лучше работает в persistent-режиме (см. README
 * patchright-nodejs), плюс это даёт стабильный фингерпринт и поддержку
 * cookies/localStorage в рамках сессии.
 *
 * Стелс-патчи (anti-detection: navigator.webdriver, runtime, permissions
 * и т.д.) применяются автоматически — никаких `--disable-blink-features`,
 * UA-override'ов и прочего вручную добавлять НЕ нужно (это даже хуже,
 * см. patchright README).
 */
async function launchBrowser (params: LaunchBrowserParams): Promise<BrowserLaunchResult> {
  const headless = params.headless ?? resolveHeadless()
  const channel = params.channel === undefined ? resolveBrowserChannel() : params.channel
  const userDataDir = params.userDataDirOverride
    ?? await fs.mkdtemp(path.join(os.tmpdir(), 'startale-gm-'))

  const launchOpts: Parameters<typeof chromium.launchPersistentContext>[1] = {
    headless,
    // viewport: null → использовать размер окна ОС (рекомендация patchright)
    viewport: null,
    // Сохраняем bypassCSP для надёжности wallet-инжекта (на случай strict
    // script-src с nonce у app.startale.com). В Chromium addInitScript
    // обычно уважает CSP, и nonce-инжект всё равно пробивает, но так надёжнее.
    bypassCSP: true,
    // ВАЖНО: включаем sandbox. По умолчанию Playwright/Patchright передаёт
    // `--no-sandbox` в Chromium — это сразу же показывает баннер
    // "Вы используете неподдерживаемый флаг командной строки: --no-sandbox"
    // и палится antibot'ами как автоматизация. patchright README прямо
    // требует Chromium Sandbox для максимального стелса.
    chromiumSandbox: true,
    // Patchright (и Playwright) хардкодят `--disable-blink-features=AutomationControlled`
    // в default args (см. patchright-core/lib/server/chromium/chromiumSwitches.js).
    // Real Chrome (channel='chrome') показывает на этот флаг жёлтый баннер
    // "Вы используете неподдерживаемый флаг командной строки: ...".
    // Сам по себе этот флаг бесполезен (новейшие Chrome всё равно навигатор-флаги
    // экспозят) — patchright стелсит через init-script, не через флаги.
    // Убираем его из default args, чтобы баннер не появлялся.
    // НЕ передаём `args: [...]` — patchright сам настраивает остальные флаги стелса.
    ignoreDefaultArgs: ['--disable-blink-features=AutomationControlled']
  }
  if (channel !== undefined) {
    launchOpts.channel = channel
  }
  if (params.proxy) {
    launchOpts.proxy = buildPlaywrightProxy(params.proxy)
  }

  const context = await chromium.launchPersistentContext(userDataDir, launchOpts)

  // WebRTC block — обязательно ДО первого page.goto / context.newPage,
  // иначе страница уже выполнит свой initial JS и сможет создать
  // RTCPeerConnection до подмены конструктора.
  await context.addInitScript({ content: WEBRTC_BLOCK_SCRIPT })

  const cleanup = async (): Promise<void> => {
    try {
      await context.close()
    } catch (err) {
      logger.warn(`[Startale GM] context.close() failed: ${err instanceof Error ? err.message : err}`)
    }
    if (!params.userDataDirOverride) {
      // удаляем только если сами создали dir
      try {
        await fs.rm(userDataDir, { recursive: true, force: true })
      } catch (err) {
        logger.warn(`[Startale GM] cleanup tempProfile failed: ${err instanceof Error ? err.message : err}`)
      }
    }
  }

  return { context, userDataDir, cleanup }
}

// ============================================================
// BROWSER FLOW: WALLET INJECTION
// ============================================================

/**
 * Регистрирует на context EIP-1193 + EIP-6963 wallet с подписью на Node-сайде.
 * Должна вызываться ДО `context.newPage()` / `page.goto()`, иначе init-script
 * не попадёт в первую загрузку страницы.
 */
async function attachInjectedWallet (
  context: BrowserContext,
  privateKey: Hex
): Promise<{ address: Address }> {
  const signer = buildInjectedSigner(privateKey)

  await context.exposeFunction('__startaleGmSign', async (req: InjectedSignRequest) => {
    try {
      return await signer.handle(req)
    } catch (err) {
      logger.error(`[Startale GM] sign error (${req.method}): ${err instanceof Error ? err.message : err}`)
      throw err
    }
  })

  await context.addInitScript({ content: buildWalletInjectScript(signer.address) })

  return { address: signer.address }
}

// ============================================================
// BROWSER FLOW: PAGE INTERACTIONS
// ============================================================

/**
 * Прогоняет UI-flow connect-wallet → выбор Soneium Wallet → подпись SIWE.
 *
 * Селекторы defensive — Startale UI может меняться. Стратегия:
 *  1. Ищем кнопку "Connect Wallet" / "Connect" / "Sign In" / "Login" среди
 *     button/role=button.
 *  2. Если её нет — возможно, виджет уже открыт сам по себе.
 *  3. В DynamicAuth modal'е ищем "Soneium Wallet" (наш инжект анонсируется как такой).
 *  4. SIWE-подпись произойдёт автоматически через injected wallet.
 *  5. Ждём пока на странице исчезнут selectors connect-кнопки или появится
 *     "Send GM back".
 *
 * Если ни один шаг не нужен (например, уже залогинены через persistent
 * cookies) — функция тихо проходит дальше.
 */
async function connectWalletIfNeeded (page: Page): Promise<void> {
  // Сначала проверим — может уже залогинены и кнопка GM сразу видна?
  const gmAlready = page.locator(`text="${SEND_GM_TEXT}"`).first()
  if (await gmAlready.isVisible().catch(() => false)) {
    return
  }

  // Шаг 1: на /sign-up Startale показывает три кнопки: Google, LINE,
  // "Connect a wallet" (data-testid="connect-existing-wallet-button"). На
  // главной может быть отдельная кнопка "Connect Wallet" / "Sign in",
  // которая редиректит на /sign-up.
  //
  // Стратегия: одним comined-локатором (через .or()) ждём любую из
  // подходящих кнопок ДО CONNECT_BUTTON_WAIT_MS. Это надёжнее чем цикл
  // c per-selector 3s timeout, потому что на медленном прокси страница
  // может рендериться 5-15с.
  //
  // ВАЖНО: НЕ используем `:has-text("Connect")` (substring match) — он
  // сматчит ЛЮБУЮ кнопку с словом Connect, включая hidden элементы в
  // shadowRoot DynamicAuth. Точные `:text-is(...)` + testid предотвращают
  // ложные клики.
  const connectAWalletBtn = page.locator('[data-testid="connect-existing-wallet-button"]')
  const connectAWalletText = page.locator('button:text-is("Connect a wallet")')
  const connectWalletText = page.locator('button:text-is("Connect Wallet")')
  const signInText = page.locator('button:text-is("Sign in"), button:text-is("Sign In")')
  const logInText = page.locator('button:text-is("Log in"), button:text-is("Login")')

  const anyConnectBtn = connectAWalletBtn
    .or(connectAWalletText)
    .or(connectWalletText)
    .or(signInText)
    .or(logInText)

  let connectClicked = false
  let clickedSignUpVariant = false
  try {
    await anyConnectBtn.first().waitFor({ state: 'visible', timeout: CONNECT_BUTTON_WAIT_MS })

    // Определяем что именно сматчилось — приоритет на /sign-up "Connect a wallet"
    // (быстрее всего, никакого redirect).
    if (await connectAWalletBtn.first().isVisible().catch(() => false)) {
      await connectAWalletBtn.first().click({ timeout: 5_000 })
      connectClicked = true
      clickedSignUpVariant = true
    } else if (await connectAWalletText.first().isVisible().catch(() => false)) {
      await connectAWalletText.first().click({ timeout: 5_000 })
      connectClicked = true
      clickedSignUpVariant = true
    } else if (await connectWalletText.first().isVisible().catch(() => false)) {
      await connectWalletText.first().click({ timeout: 5_000 })
      connectClicked = true
    } else if (await signInText.first().isVisible().catch(() => false)) {
      await signInText.first().click({ timeout: 5_000 })
      connectClicked = true
    } else if (await logInText.first().isVisible().catch(() => false)) {
      await logInText.first().click({ timeout: 5_000 })
      connectClicked = true
    }
  } catch (err) {
    // Connect-кнопка не появилась за 30s. На практике это почти всегда
    // означает проблему с прокси: страница висит на спиннере, JS-bundle
    // не догрузился, React не отрендерил Connect-кнопку. Сигнализируем
    // верхнему циклу — он закроет браузер, удалит tempProfile и попробует
    // другой прокси (до BROWSER_FLOW_MAX_ATTEMPTS попыток).
    //
    // firstLine(...) обрезает многострочный "Call log:" блок Playwright,
    // чтобы в консоль ушла одна аккуратная строка вместо паркета.
    const errMsg = firstLine(err instanceof Error ? err.message : String(err))
    throw new Error(
      `Connect-кнопка не появилась за ${CONNECT_BUTTON_WAIT_MS}ms — ` +
      `вероятно проблема с прокси. (${errMsg})`
    )
  }

  if (connectClicked && !clickedSignUpVariant) {
    // Кликнули "Connect Wallet" на главной → ждём пока редиректнёт на /sign-up,
    // там кликнем "Connect a wallet" чтобы открыть wallet selection modal.
    try {
      await connectAWalletBtn.first().waitFor({ state: 'visible', timeout: 15_000 })
      await connectAWalletBtn.first().click({ timeout: 5_000 })
    } catch (err) {
      logger.warn(`[Startale GM] "Connect a wallet" на /sign-up не найден: ${err instanceof Error ? err.message : err}`)
    }
  }

  // Шаг 2: в открывшемся DynamicAuth modal'е выбираем наш wallet.
  //
  // ВАЖНО: наш EIP-6963 announce представляется как "Soneium Wallet"
  // (не MetaMask) чтобы DynamicAuth применил стандартный wallet-flow
  // (eth_requestAccounts → personal_sign), а не MetaMask-specific flow
  // ("Click connect in popup" + polling). См. WALLET_INJECT_SCRIPT_TEMPLATE.
  //
  // У DynamicAuth modal текст wallet name живёт в span'е с классом
  // `typography typography--body-normal typography--medium typography--primary`.
  // DynamicAuth прокручивает список длинный — наш wallet может быть
  // не сразу виден.
  const ourWalletName = 'Soneium Wallet'
  const walletSelectors = [
    `span.typography:text-is("${ourWalletName}")`,
    `span:text-is("${ourWalletName}")`,
    `button:has(span:text-is("${ourWalletName}"))`,
    `[role="button"]:has(span:text-is("${ourWalletName}"))`,
    `li:has(span:text-is("${ourWalletName}"))`,
    `button:text-is("${ourWalletName}")`,
    `button:has-text("${ourWalletName}")`
  ]
  let walletClicked = false
  for (const sel of walletSelectors) {
    const el = page.locator(sel).first()
    try {
      // 12s timeout — wallet может быть не в начале списка, нужен скролл.
      // DynamicAuth modal chunks (privy/dynamicauth) грузятся через прокси.
      await el.waitFor({ state: 'visible', timeout: 12_000 })
      await el.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => { /* ignore */ })
      await el.click({ timeout: 5_000 })
      walletClicked = true
      break
    } catch {
      /* следующий селектор */
    }
  }
  if (!walletClicked) {
    logger.warn(`[Startale GM] "${ourWalletName}" не найден в modal — возможно DynamicAuth не показывает все EIP-6963 wallets`)
  }

  // Шаг 3: ждём пока SIWE-подпись завершится и UI обновится.
  // Сигнал готовности = появление кнопки "Send GM back" ИЛИ исчезновение
  // connect-кнопок. Polling до SEND_GM_WAIT_MS.
  const gmReady = page.locator(`text="${SEND_GM_TEXT}"`).first()
  try {
    await gmReady.waitFor({ state: 'visible', timeout: SEND_GM_WAIT_MS })
  } catch (err) {
    const errMsg = firstLine(err instanceof Error ? err.message : String(err))
    throw new Error(
      `Auth flow: кнопка "${SEND_GM_TEXT}" не появилась за ${SEND_GM_WAIT_MS}ms ` +
      `— SIWE не прошла или UI изменился. (${errMsg})`
    )
  }
}

/**
 * Сколько ждём пока кнопка "Send GM back" станет enabled после того, как
 * она появилась на экране. После SIWE-подписи Startage app ещё подгружает
 * `/mission`, `/points`, `/session-key` — пока эти XHR не завершились,
 * кнопка disabled (React-controlled `disabled` prop). На медленном прокси
 * это занимает 5-15s.
 */
const SEND_GM_ENABLED_WAIT_MS = 60_000
const SEND_GM_ENABLED_POLL_MS = 500

/**
 * Кликает кнопку "Send GM back". Перед кликом убеждаемся что она видна и
 * enabled. Используем button:has(span:has-text(...)) — если span внутри
 * button, кликаем по button, чтобы Playwright не пытался кликнуть по
 * inline-span (который может игнорировать pointer events).
 *
 * Все 4 candidates-селектора матчат ОДНУ И ТУ ЖЕ DOM-кнопку (разная
 * precision на случай DOM-изменений). Поэтому если кнопка временно
 * disabled, бесполезно пробовать следующий селектор — это тот же элемент.
 * Стратегия: найти первый селектор, который видит кнопку → polling-ом
 * дождаться enabled state → кликнуть.
 */
async function clickSendGmButton (page: Page): Promise<void> {
  // В порядке приоритета: span с whitespace-nowrap → любой span с текстом → text-only.
  const candidates = [
    'button:has(span.whitespace-nowrap:has-text("Send GM back"))',
    'button:has(span:has-text("Send GM back"))',
    `button:has-text("${SEND_GM_TEXT}")`,
    `[role="button"]:has-text("${SEND_GM_TEXT}")`
  ]

  // Шаг 1: находим первый селектор, который видит кнопку.
  let target: ReturnType<Page['locator']> | undefined
  for (const sel of candidates) {
    const el = page.locator(sel).first()
    try {
      await el.waitFor({ state: 'visible', timeout: 5_000 })
      target = el
      break
    } catch {
      /* следующий селектор */
    }
  }
  if (!target) {
    throw new Error(`Не нашли visible кнопку "${SEND_GM_TEXT}" ни одним из ${candidates.length} селекторов`)
  }

  // Шаг 2: ждём пока кнопка станет enabled.
  const startTs = Date.now()
  let enabled = await target.isEnabled().catch(() => false)
  while (!enabled && (Date.now() - startTs) < SEND_GM_ENABLED_WAIT_MS) {
    await sleep(SEND_GM_ENABLED_POLL_MS)
    enabled = await target.isEnabled().catch(() => false)
  }
  if (!enabled) {
    throw new Error(`Кнопка "${SEND_GM_TEXT}" остаётся disabled после ${SEND_GM_ENABLED_WAIT_MS}ms — возможно user уже отправил GM сегодня или app не дозагрузил state`)
  }

  // Шаг 3: клик. Playwright всё равно сделает actionability-check перед
  // кликом, но мы уже убедились что кнопка enabled.
  await target.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => { /* ignore */ })
  await target.click({ timeout: 10_000 })
}

// ============================================================
// BROWSER FLOW: ON-CHAIN CONFIRM POLLING
// ============================================================

/**
 * Polling on-chain `hasCheckedInToday(SA)` пока не вернёт `true` или
 * не выйдет таймаут. Это самый надёжный способ убедиться что транзакция
 * прошла — UI-индикаторы могут лгать (toast → fade out быстрее чем
 * мы успеем поймать).
 */
async function waitForOnChainConfirm (
  publicClient: PublicClient,
  saAddress: Address,
  hasCheckedInTodayFn: (client: PublicClient, sa: Address) => Promise<boolean>,
  opts: { timeoutMs?: number, intervalMs?: number } = {}
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? ON_CHAIN_CONFIRM_TIMEOUT_MS
  const intervalMs = opts.intervalMs ?? ON_CHAIN_POLL_INTERVAL_MS
  const start = Date.now()
  let pollCount = 0
  while (Date.now() - start < timeoutMs) {
    pollCount++
    try {
      const done = await hasCheckedInTodayFn(publicClient, saAddress)
      if (done) {
        const elapsed = ((Date.now() - start) / 1000).toFixed(1)
        logger.info(`[Startale GM] on-chain confirm: hasCheckedInToday=true (через ${elapsed}s, ${pollCount} polls)`)
        return true
      }
    } catch (err) {
      logger.warn(`[Startale GM] on-chain poll #${pollCount} failed: ${err instanceof Error ? err.message : err}`)
    }
    await new Promise(r => setTimeout(r, intervalMs))
  }
  return false
}

// ============================================================
// BROWSER FLOW: FULL ORCHESTRATOR
// ============================================================

interface RunBrowserGmFlowParams {
  privateKey: Hex
  saAddress: Address
  proxy: ProxyConfig | null
  publicClient: PublicClient
  hasCheckedInToday: (client: PublicClient, sa: Address) => Promise<boolean>
}

interface RunBrowserGmFlowResult {
  /** true = на блокчейне зафиксирован новый GM от SA. */
  confirmed: boolean
  error?: string
  /** Зафиксированный финальный URL страницы (для отладки). */
  finalUrl?: string
}

/**
 * Полный browser-flow:
 *   1. Запуск Patchright (Chromium со стелс-патчами) с tempProfile + прокси.
 *   2. Инжект EIP-1193 wallet.
 *   3. Открытие app.startale.com.
 *   4. Connect Wallet → "Soneium Wallet" → SIWE auth.
 *   5. Click "Send GM back".
 *   6. Polling on-chain hasCheckedInToday(SA).
 *   7. Cleanup (close context, rm tempProfile).
 *
 * Все ошибки UI ловятся, cleanup гарантирован через try/finally.
 *
 * Экспортируется (`export`), потому что `StartaleGmDeps.runBrowserFlow` 
 * использует `typeof runStartaleGmBrowserFlow` как сигнатуру для DI-override.
 */
export async function runStartaleGmBrowserFlow (
  params: RunBrowserGmFlowParams
): Promise<RunBrowserGmFlowResult> {
  let launched: BrowserLaunchResult | null = null
  let finalUrl: string | undefined

  try {
    launched = await launchBrowser({ proxy: params.proxy })
    const { context } = launched

    // Блокируем logs.dynamicauth.com — это telemetry, не нужно для SIWE flow.
    // Через прокси они иногда возвращают HTTP 413 (Payload Too Large), и
    // DynamicAuth уходит в retry-loop, который блокирует main thread →
    // React не успевает рендерить wallet-кнопки → наш скрипт таймаутит.
    //
    // Возвращаем 204 No Content (DynamicAuth трактует как "OK ack").
    await context.route('**/logs.dynamicauth.com/**', async route => {
      try {
        await route.fulfill({ status: 204, body: '' })
      } catch (_) {
        // Если route уже handled, ignore
      }
    })
    // Cloudflare insights beacon — фейлится по CORS и спамит console.error.
    // Возвращаем 204 чтобы убрать шум из логов.
    await context.route('**/static.cloudflareinsights.com/**', async route => {
      try {
        await route.fulfill({ status: 204, body: '' })
      } catch (_) { /* ignore */ }
    })

    await attachInjectedWallet(context, params.privateKey)

    // Persistent-context Chromium всегда открывает дефолтную about:blank
    // страницу. context.newPage() создал бы вторую вкладку. Используем
    // существующую — addInitScript/exposeFunction зарегистрированы на
    // context до navigation, так что wallet-инжект попадёт в page при
    // первом page.goto.
    const existing = context.pages()
    const page: Page = existing.length > 0 ? existing[0]! : await context.newPage()

    // waitUntil: 'commit' (а не 'networkidle' / 'load') — SPA app.startale.com
    // держит постоянные WS/long-polling соединения, поэтому network НИКОГДА
    // не становится idle, и `load` event тоже задерживается. 'commit' —
    // самый ранний — резолвится как только сервер ответил первыми байтами.
    // Дальше React-bundle догружается через JS dynamic imports, и фактическую
    // готовность UI ловим через connectWalletIfNeeded (он ждёт кнопку).
    await page.goto(STARTALE_URL, {
      waitUntil: 'commit',
      timeout: 30_000
    })

    // Подождём пока domcontentloaded произойдёт — это нужно для дальнейших
    // page-операций (на 'commit' стадии document может быть ещё пустой).
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => { /* ignore — продолжаем */ })

    await connectWalletIfNeeded(page)
    await clickSendGmButton(page)

    // После клика — polling on-chain. UI может моргнуть toast/loader,
    // но единственный надёжный сигнал — `hasCheckedInToday(SA)=true`.
    const confirmed = await waitForOnChainConfirm(
      params.publicClient,
      params.saAddress,
      params.hasCheckedInToday
    )

    finalUrl = page.url()

    if (!confirmed) {
      return {
        confirmed: false,
        error: `On-chain GM не подтверждён за ${ON_CHAIN_CONFIRM_TIMEOUT_MS / 1000}s после клика`,
        ...(finalUrl !== undefined ? { finalUrl } : {})
      }
    }

    return {
      confirmed: true,
      ...(finalUrl !== undefined ? { finalUrl } : {})
    }
  } catch (err) {
    // firstLine(...) обрезает многострочный Playwright "Call log:" и любые
    // другие многострочные stack traces до одной аккуратной строки. Иначе
    // эта ошибка прилетит наверх в performStartaleGm и threadResult, и
    // консоль зальёт паркетом локаторов.
    const msg = firstLine(err instanceof Error ? err.message : String(err))
    return {
      confirmed: false,
      error: msg,
      ...(finalUrl !== undefined ? { finalUrl } : {})
    }
  } finally {
    if (launched) {
      await launched.cleanup()
    }
  }
}

// ============================================================
// MAIN
// ============================================================

export interface StartaleGmResult {
  success: boolean
  walletAddress?: Address
  smartAccountAddress?: Address
  userOpHash?: Hex
  transactionHash?: Hex
  error?: string
  message?: string
  skipped?: boolean
  reason?: string
  [key: string]: unknown
}

interface StartaleGmDeps {
  /** Создание HTTP клиента под portal API. */
  createHttpClient?: (proxy: ProxyConfig | null) => StartaleGmHttpClient
  /** Возвращает прокси для API/браузера или null если прямой fetch. */
  pickProxy?: () => ProxyConfig | null
  /** publicClient (RPC fallback через rpc-manager). */
  publicClient?: PublicClient
  /** Override portal-маппинга. */
  getSmartAccountAddress?: typeof getSmartAccountAddress
  /** Override portal-progress. */
  checkPortalProgress?: typeof checkPortalProgress
  /** Override on-chain idempotency check (DailyCheckIn.hasCheckedInToday). */
  hasCheckedInToday?: typeof hasCheckedInToday
  /** Override browser-flow (для тестов). */
  runBrowserFlow?: typeof runStartaleGmBrowserFlow
  /** Override DateTime для тестов. */
  now?: () => Date
}

/**
 * Lazy-init publicClient через rpcManager (fallback на 4 RPC).
 * Создаётся только при первом обращении к performStartaleGm.
 */
let _defaultPublicClient: PublicClient | null = null
function getDefaultPublicClient (): PublicClient {
  if (!_defaultPublicClient) {
    _defaultPublicClient = rpcManager.createPublicClient(soneiumChain)
  }
  return _defaultPublicClient
}

function getDefaultDeps (): Required<StartaleGmDeps> {
  return {
    createHttpClient: createStartaleGmHttpClient,
    pickProxy: () => {
      const pm = ProxyManager.getInstance()
      if (!pm.hasProxies()) return null
      return pm.getRandomProxy()
    },
    publicClient: getDefaultPublicClient(),
    getSmartAccountAddress,
    checkPortalProgress,
    hasCheckedInToday,
    runBrowserFlow: runStartaleGmBrowserFlow,
    now: () => new Date()
  }
}

/**
 * Основной flow модуля startale-gm — переписан на browser-automation.
 *
 *  1. EOA → privateKeyToAccount → owner для browser inject.
 *  2. Прокси для API + браузера.
 *  3. Portal mapping → SA address (если нет → skipped).
 *  4. eth_getCode(SA) — должен быть deployed (если нет → skipped).
 *  5. On-chain DailyCheckIn.hasCheckedInToday(SA) → если true → skipped.
 *  6. Portal bonus-dapp → quests[0] (ИНФОРМАТИВНО, не блокирует: 10/10 и not-found
 *     не скипают, errors → warn; GM делается всегда когда on-chain позволяет.
 *     Это позволяет модулю работать на смене сезона без правки кода).
 *  7. Sleep 0.4-1.5s (anti-burst).
 *  8. Patchright Chromium launch с tempProfile + прокси, EIP-1193 inject, click "Send GM back".
 *     Retry до BROWSER_FLOW_MAX_ATTEMPTS попыток с новым случайным прокси
 *     при любой browser/proxy-ошибке (Connect-таймаут, net::ERR_*, и т.д.).
 *     НЕ ретраим только on-chain confirm timeout (UserOp уже в полёте).
 *  9. Polling on-chain hasCheckedInToday(SA) — финальный признак успеха.
 * 10. Cleanup tempProfile.
 *
 * НЕ ИСПОЛЬЗУЕТ bundler/paymaster/UserOp — всю эту логику теперь делает
 * сам frontend app.startale.com после нашего Connect+SIWE.
 */
export async function performStartaleGm (
  privateKey: `0x${string}`,
  deps: StartaleGmDeps = {}
): Promise<StartaleGmResult> {
  const d: Required<StartaleGmDeps> = { ...getDefaultDeps(), ...deps }
  const owner = privateKeyToAccount(privateKey)
  const eoa = owner.address
  logger.info(`Startale GM: запуск для ${eoa}`)

  try {
    // Прокси для browser-flow выбирается ВНУТРИ retry-цикла ниже —
    // на каждой попытке свой случайный прокси через d.pickProxy().
    //
    // httpFactory создаёт новый HTTP-клиент со свежим прокси на каждый вызов.
    // Используется в portal-функциях для ротации per retry attempt.
    const httpFactory = (): StartaleGmHttpClient => d.createHttpClient(d.pickProxy())

    // 1. Portal mapping → SA address (с ротацией прокси per retry)
    const saAddress = await d.getSmartAccountAddress(httpFactory, eoa)
    if (!saAddress) {
      return {
        success: true, walletAddress: eoa, skipped: true,
        reason: 'Smart Account не создан в Soneium portal (зайдите на app.startale.com)'
      }
    }
    logger.info(`[Startale GM] SA: ${saAddress}`)

    // 1.5. Sanity check: SA должен быть задеплоен on-chain
    try {
      const saCode = await d.publicClient.getCode({ address: saAddress })
      if (!saCode || saCode === '0x') {
        return {
          success: true, walletAddress: eoa, smartAccountAddress: saAddress, skipped: true,
          reason: 'Smart Account есть в portal, но не задеплоен on-chain (зайдите на app.startale.com и сделайте 1 действие)'
        }
      }
    } catch (err) {
      logger.warn(`[Startale GM] eth_getCode failed: ${err instanceof Error ? err.message : err} → продолжаю без проверки`)
    }

    // 2. On-chain idempotency check (главный pre-check, который остаётся без браузера).
    //    Контракт сам считает "сегодня" по UTC; reset в 00:00 UTC.
    let alreadyCheckedIn = false
    try {
      alreadyCheckedIn = await d.hasCheckedInToday(d.publicClient, saAddress)
    } catch (err) {
      logger.warn(`[Startale GM] hasCheckedInToday failed: ${err instanceof Error ? err.message : err} — полагаемся на portal-проверку ниже`)
    }
    if (alreadyCheckedIn) {
      const reason = 'GM уже отправлен сегодня on-chain (DailyCheckIn.hasCheckedInToday=true, reset 00:00 UTC)'
      logger.info(`[Startale GM] ${reason} → skip`)
      return {
        success: true, walletAddress: eoa, smartAccountAddress: saAddress, skipped: true, reason
      }
    }

    // 3. Portal quest progress (с ротацией прокси per retry).
    //
    // ВАЖНО: portal-проверка ИНФОРМАТИВНАЯ, не блокирующая. Никакие её
    // результаты больше не возвращают `skipped`. Причины:
    //
    //   1. 10/10 (`portal.isDone || completed >= required`) — Startale
    //      platform начисляет поинты за ежедневный GM ДАЖЕ после того как
    //      недельный квест полностью выполнен.
    //   2. not-found (квест отсутствует в bonus-dapp списке) — это
    //      штатная ситуация в межсезонье / при смене QUEST_DAPP_ID
    //      (`startale_10` → `startale_11` и т.д.). On-chain контракт
    //      DailyCheckIn (0x0B9f...) работает независимо от сезонов и
    //      продолжает начислять поинты. Блокировать GM из-за того, что
    //      portal перестал отдавать `startale_10`, — означало бы выключить
    //      модуль на смене сезона.
    //   3. portal-API недоступен / Cloudflare блок / network error — это
    //      отдельная проблема прокси-инфраструктуры, не должна влиять на
    //      основное действие (GM). Логируем warning и продолжаем.
    //
    // Защита от дабл-GM в один UTC-день обеспечивается ВЫШЕ on-chain через
    // DailyCheckIn.hasCheckedInToday(SA) — контракт реверитит
    // AlreadyCheckedInToday() при повторе, так что дубликат технически
    // невозможен.
    let portal: QuestProgress = { found: false, isDone: false, completed: 0, required: 0 }
    try {
      portal = await d.checkPortalProgress(httpFactory, eoa)
      if (!portal.found) {
        logger.info(`[Startale GM] quest "${QUEST_DAPP_ID}" не найден в bonus-dapp (возможно, межсезонье или смена сезона) — GM всё равно делаем (поинты начисляются on-chain)`)
      } else {
        logger.info(`[Startale GM] portal progress: ${portal.completed}/${portal.required} (10/10 skip отключён — GM даёт поинты ежедневно)`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(`[Startale GM] portal-проверка прогресса упала: ${msg} → продолжаю без неё (главный гард — on-chain hasCheckedInToday уже пройден)`)
    }

    // 4. Anti-burst pause
    await sleep(randomBetween(PRE_BROWSER_PAUSE_MIN_MS, PRE_BROWSER_PAUSE_MAX_MS))

    // 5. Browser flow с retry: до BROWSER_FLOW_MAX_ATTEMPTS попыток, на
    // каждой свой случайный прокси. Внутри runStartaleGmBrowserFlow есть
    // try/finally который закрывает persistent-context И удаляет
    // tempProfile, так что каждая попытка стартует с чистого листа.
    //
    // НЕ ретраим только когда browserResult.error = "On-chain GM не
    // подтверждён за ..." — это значит UserOp уже улетел через бандлер,
    // повторный клик с другим прокси создаст дубликат и упадёт в
    // AlreadyCheckedInToday revert (паймастер заплатит зря).
    let browserResult: RunBrowserGmFlowResult | undefined
    for (let attempt = 1; attempt <= BROWSER_FLOW_MAX_ATTEMPTS; attempt++) {
      const browserProxy = d.pickProxy()
      const proxyLabel = browserProxy
        ? `${browserProxy.host}:${browserProxy.port}`
        : 'direct'
      logger.info(`[Startale GM] browser попытка ${attempt}/${BROWSER_FLOW_MAX_ATTEMPTS} (${proxyLabel})`)

      browserResult = await d.runBrowserFlow({
        privateKey,
        saAddress,
        proxy: browserProxy,
        publicClient: d.publicClient,
        hasCheckedInToday: d.hasCheckedInToday
      })

      if (browserResult.confirmed) break

      const errMsg = browserResult.error ?? 'unknown'

      if (isOnChainConfirmFailure(errMsg)) {
        // UserOp уже отправлен — ретрай только усугубит. Выходим с failure.
        logger.warn(`[Startale GM] попытка ${attempt}/${BROWSER_FLOW_MAX_ATTEMPTS}: ${errMsg} → не ретраим (UserOp уже улетел)`)
        break
      }

      if (attempt < BROWSER_FLOW_MAX_ATTEMPTS) {
        logger.warn(`[Startale GM] попытка ${attempt}/${BROWSER_FLOW_MAX_ATTEMPTS} неуспешна: ${errMsg} → новый прокси`)
        await sleep(BROWSER_FLOW_RETRY_DELAY_MS)
      } else {
        logger.warn(`[Startale GM] попытка ${attempt}/${BROWSER_FLOW_MAX_ATTEMPTS} неуспешна: ${errMsg} → лимит исчерпан`)
      }
    }

    // browserResult гарантированно определён: цикл выполнил минимум 1 итерацию.
    if (!browserResult || !browserResult.confirmed) {
      const error = browserResult?.error ?? `GM не подтверждён после ${BROWSER_FLOW_MAX_ATTEMPTS} попыток`
      return {
        success: false, walletAddress: eoa, smartAccountAddress: saAddress, error
      }
    }

    logger.success(`[Startale GM] GM отправлен и подтверждён on-chain (SA=${saAddress})`)
    return {
      success: true,
      walletAddress: eoa,
      smartAccountAddress: saAddress,
      message: !portal.found
        ? 'GM sent (daily, no active quest)'
        : portal.completed >= portal.required
          ? 'GM sent (daily, beyond quest)'
          : `GM sent (${portal.completed + 1}/${portal.required})`
    }
  } catch (error) {
    const msg = firstLine(error instanceof Error ? error.message : 'Неизвестная ошибка')
    logger.error('Ошибка Startale GM', msg)
    return { success: false, walletAddress: eoa, error: msg }
  }
}
