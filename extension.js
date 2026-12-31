const vscode = require('vscode')
const cp = require('child_process')
const fs = require('fs')
const path = require('path')

const WINDOW_LABELS = { session: '5 小时', weekly: '本周', monthly: '本月' }
const STATUS_WINDOW_LABELS = { session: '5h', weekly: '本周', monthly: '本月' }
const PRODUCT = 'coding-plan'
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const WARN_THRESHOLDS = [60, 90] // 跨阈值触发一次主动告警（百分比）

let contextRef
let panel
let loginProcess
let loginTimer
let lastLoginHome
let loginPendingCode = false
const statusItems = new Map() // account_id -> StatusBarItem
const lastUsage = new Map() // home -> 最近一次成功用量，供瞬时网络失败时保留
let refreshTimer
let refreshPromise
let output
const alertLevel = new Map() // account_id -> 已告警的最高阈值档位，回落再升才重复

const cfg = () => vscode.workspace.getConfiguration('traeArkUsage')
const isWin = process.platform === 'win32'

function log(msg) {
  if (!output) output = vscode.window.createOutputChannel('Ark Usage')
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19)
  output.appendLine(`[${t}] ${msg}`)
}

/** 仅在跨过更高阈值档位时弹一次通知；用量回落到档位以下后重置 */
function checkThreshold(account, used) {
  if (!cfg().get('alertOnThreshold', true)) return
  const reached = WARN_THRESHOLDS.filter((x) => used >= x).length // 0/1/2 档
  const prev = alertLevel.get(account.accountId) || 0
  if (reached > prev) {
    const threshold = WARN_THRESHOLDS[reached - 1]
    const level = reached >= 2 ? vscode.window.showErrorMessage : vscode.window.showWarningMessage
    level.call(vscode.window, `Ark 账号 ${account.name} 用量已达 ${fmtPct(used)}（阈值 ${threshold}%），请注意额度`, '打开控制台')
      .then((pick) => { if (pick === '打开控制台') vscode.env.openExternal(vscode.Uri.parse('https://console.volcengine.com/ark')) })
  }
  alertLevel.set(account.accountId, reached)
}

/** 解析 arkcli：优先配置路径，否则在 PATH 中手动探测（Windows 下 Node 不按 PATHEXT 自动解析） */
function resolveArkcli() {
  const configured = String(cfg().get('arkcliPath', '') || '').trim()
  if (configured) {
    try { if (fs.existsSync(configured)) return configured } catch (e) { /* 路径无效则落到 PATH */ }
  }
  if (isWin) {
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
    for (const dir of dirs) {
      for (const ext of ['.exe', '.cmd', '.bat']) {
        const candidate = path.join(dir, `arkcli${ext}`)
        try { if (fs.existsSync(candidate)) return candidate } catch (e) { /* 忽略无权限目录 */ }
      }
    }
  }
  return 'arkcli'
}

/** Windows 下 .cmd/.bat 批处理无法直接 spawn，必须经 cmd 解释器启动 */
function useShell(bin) {
  return isWin && /\.(cmd|bat)$/i.test(bin)
}

/** 兼容 arkcli 的字符串错误、{ code, message } 以及 Error */
function errorText(value) {
  if (!value) return ''
  if (typeof value === 'string') return value.trim()
  if (value instanceof Error) return errorText(value.message)
  if (typeof value === 'object') {
    const message = errorText(value.error) || errorText(value.message) || errorText(value.errmsg) || errorText(value.error_description)
    const code = value.code === undefined || value.code === null ? '' : String(value.code)
    if (message) return code && !message.includes(code) ? `${code}: ${message}` : message
    if (code) return code
  }
  return String(value).trim()
}

function isAuthError(message) {
  return /CredentialInvalid|InvalidCredential|InvalidToken|TokenExpired|ExpiredToken|Unauthorized|AuthenticationRequired|invalid_grant|refresh_token|STS\s*续期|re-?login|not\s+logged\s+in|login\s+required|\b401\b|未登录|未授权|登录已失效|请先登录|凭据(?:已)?失效|认证失败/i.test(message)
}

/** 去掉终端控制符并脱敏 CLI 错误，保留可读原因 */
function sanitizeCliMessage(value) {
  return String(value || '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\r/g, '')
    .replace(/https?:\/\/[^\s]+/g, '<URL>')
    .replace(/(["']?(?:code|token|refresh_token|access_token|id_token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1<REDACTED>')
    .replace(/[A-Za-z0-9+/=_-]{80,}/g, '<REDACTED>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
}

/** 识别原生 SSO 两阶段流程的 authorize_pending，并取出授权 URL */
function parseAuthorizePending(value) {
  const text = String(value || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return ''
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    const findUrl = (node) => {
      if (!node || typeof node !== 'object') return ''
      if (node.stage === 'authorize_pending' || node.authorize_url || node.authorizeUrl) {
        const url = String(node.authorize_url || node.authorizeUrl || '').trim()
        if (/^https:\/\//.test(url)) return url
      }
      for (const key of ['data', 'result']) {
        const nested = findUrl(node[key])
        if (nested) return nested
      }
      return ''
    }
    return findUrl(parsed)
  } catch (e) {
    return ''
  }
}

/** 结束子进程：Windows 经 shell 启动时存在 cmd 包装层，需 /T 连带进程树一起终止 */
function killProcess(child) {
  if (!child) return
  if (isWin) {
    try {
      const killer = cp.spawn('taskkill', ['/pid', child.pid, '/T', '/F'], { windowsHide: true })
      killer.on('error', () => { try { child.kill() } catch (e2) { /* 忽略 */ } })
      return
    } catch (e) { /* 落到 kill */ }
  }
  try { child.kill() } catch (e) { /* 忽略 */ }
}

/** 插件自管账号根：globalStorage/accounts */
function managedRoot() {
  const root = path.join(contextRef.globalStorageUri.fsPath, 'accounts')
  fs.mkdirSync(root, { recursive: true })
  return root
}

/** Windows 仅注入 USERPROFILE；类 Unix 用 HOME */
function buildEnv(home) {
  const env = Object.assign({}, process.env)
  if (isWin) { env.USERPROFILE = home; delete env.HOME } else { env.HOME = home }
  return env
}

function execArk(args, home, extra = {}) {
  return new Promise((resolve, reject) => {
    const bin = resolveArkcli()
    const timeoutMs = Number(extra.timeout) > 0 ? Number(extra.timeout) : 30000
    let timer
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    let child
    try {
      child = cp.execFile(
        bin, args,
        { env: buildEnv(home), timeout: 0, windowsHide: true, shell: useShell(bin), maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const text = typeof stdout === 'string' ? stdout.trim() : ''
          const start = text.indexOf('{')
          if (start >= 0) {
            try {
              const value = JSON.parse(text.slice(start))
              if (value && value.ok === false) {
                finish(reject, new Error(errorText(value.error) || errorText(value.message) || 'arkcli 返回失败')); return
              }
              finish(resolve, value); return
            } catch (e) { /* 落到错误分支 */ }
          }
          finish(reject, new Error(errorText(stderr) || errorText(error) || 'arkcli 无有效输出'))
        },
      )
    } catch (e) {
      reject(new Error(errorText(e) || '无法启动 arkcli')); return
    }
    timer = setTimeout(() => {
      finish(reject, new Error(`arkcli 超时（${Math.round(timeoutMs / 1000)} 秒）`))
      killProcess(child)
    }, timeoutMs)
  })
}

/** 插件自管账号根：globalStorage/accounts 下的每个目录是一个独立账号配置根 */
function managedHomes() {
  const root = managedRoot()
  let dirs
  try { dirs = fs.readdirSync(root, { withFileTypes: true }) } catch (e) { return [] }
  return dirs.filter((d) => d.isDirectory()).map((d) => path.join(root, d.name))
}

/** 只允许操作 accounts 根下的直接子目录，homeName 来自 webview 消息也不可越界 */
function resolveManagedHome(homeName) {
  const root = path.resolve(managedRoot())
  const home = path.resolve(root, String(homeName || ''))
  const homes = managedHomes().map((dir) => path.resolve(dir))
  if (path.dirname(home) !== root || !homes.includes(home)) return null
  return home
}

/**
 * 一次性迁移：早期版本扩展 ID 为 local.trae-ark-usage，发布者改名后 globalStorage
 * 目录随扩展 ID 变化，旧账号配置根不会自动跟随，需在激活时迁入当前存储。
 * 已存在同名目录时跳过，绝不覆盖现有凭据。
 */
function migrateLegacyAccounts() {
  const storageDir = path.dirname(contextRef.globalStorageUri.fsPath)
  const legacyRoot = path.join(storageDir, 'local.trae-ark-usage', 'accounts')
  if (!fs.existsSync(legacyRoot)) return
  const targetRoot = managedRoot()
  let migrated = 0
  let entries
  try { entries = fs.readdirSync(legacyRoot, { withFileTypes: true }) } catch (e) { return }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = path.join(targetRoot, entry.name)
    if (fs.existsSync(target)) continue
    try {
      fs.cpSync(path.join(legacyRoot, entry.name), target, { recursive: true })
      migrated += 1
    } catch (e) {
      log(`旧版账号目录迁移失败 ${entry.name}：${String(e.message || e)}`)
    }
  }
  if (migrated) log(`已从旧版存储迁移 ${migrated} 个账号配置根`)
}

function identityCacheFile(home) {
  return path.join(contextRef.globalStorageUri.fsPath, 'identity-cache', `${path.basename(home)}.json`)
}

function readIdentityCache(home) {
  try {
    const v = JSON.parse(fs.readFileSync(identityCacheFile(home), 'utf8'))
    const accountId = String(v.accountId || '').trim()
    if (!accountId) return null
    return { accountId, name: String(v.name || accountId).trim() || accountId, home }
  } catch (e) { return null }
}

function writeIdentityCache(home, account) {
  try {
    const file = identityCacheFile(home)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ accountId: account.accountId, name: account.name }, null, 2), 'utf8')
  } catch (e) { /* 缓存仅用于失败时保留身份，写入失败不影响查询 */ }
}

async function whoami(home) {
  const v = await execArk(['auth', 'whoami', '--format', 'json'], home)
  const accountId = String(v.account_id || v.user_id || '').trim()
  if (!accountId) throw new Error('whoami 未返回账号标识')
  const account = { accountId, name: String(v.name || v.user_name || '').trim(), home }
  writeIdentityCache(home, account)
  return account
}

async function usage(home) {
  return execArk(['usage', 'plan', '--product', PRODUCT, '--format', 'json'], home)
}

function isTransientError(message) {
  return /context deadline exceeded|Client\.Timeout|awaiting headers|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network error|connection reset|arkcli 超时|超时/i.test(message)
}

/** usage 没有官方重试参数，仅对网络/超时类错误重试一次；认证和套餐错误不重试 */
async function usageWithRetry(home) {
  try {
    return await usage(home)
  } catch (e) {
    const message = errorText(e)
    if (!isTransientError(message)) throw e
    const cached = readIdentityCache(home)
    log(`  ${cached ? cached.name : path.basename(home)} 查询瞬时失败，2 秒后重试：${message}`)
    await new Promise((resolve) => setTimeout(resolve, 2000))
    return usage(home)
  }
}

const clamp = (n) => Math.max(0, Math.min(100, typeof n === 'number' && Number.isFinite(n) ? n : 0))
const fmtPct = (v) => {
  const rounded = Math.round(v * 10) / 10
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`
}
function fmtReset(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
function shortName(name) {
  const t = (name || '账号').trim() || '账号'
  return t.length <= 6 ? t : `${t.slice(0, 6)}…`
}
const FOREGROUND_COLOR = 'var(--vscode-foreground)'
const MUTED_COLOR = 'var(--vscode-descriptionForeground)'
function usageColor(used) {
  if (used >= 90) return 'var(--vscode-charts-red)'
  if (used >= 60) return 'var(--vscode-charts-yellow)'
  return 'var(--vscode-charts-green)'
}
function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value ?? '').replace(/[&<>"']/g, (ch) => entities[ch])
}
function styledText(text, color) {
  return `<span style="color:${color};">${escapeHtml(text)}</span>`
}
function setStatusLevel(item, level) {
  if (level === 'error') {
    item.color = new vscode.ThemeColor('statusBarItem.errorForeground')
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground')
  } else if (level === 'warning') {
    item.color = new vscode.ThemeColor('statusBarItem.warningForeground')
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground')
  } else {
    item.color = new vscode.ThemeColor('statusBar.foreground')
    item.backgroundColor = undefined
  }
}
function formatStatus(account, session, used, multi) {
  const showRemaining = cfg().get('showRemaining', false)
  const shown = showRemaining ? 100 - used : used
  const value = `${showRemaining ? '余' : ''}${fmtPct(shown)}`
  if (multi) return `$(zap) ${shortName(account.name)} ${value}`
  const windowLabel = STATUS_WINDOW_LABELS[session.label] || session.label
  return `$(zap) Ark ${windowLabel} ${value}`
}
function pickItem(v) {
  const items = (v && Array.isArray(v.items)) ? v.items : []
  return items.find((i) => i && i.product === PRODUCT && i.subscribed !== false) || items.find((i) => i && i.subscribed !== false) || items[0]
}

/** 枚举自管账号配置根并按 account_id 去重，返回账号清单 */
async function listAccounts() {
  const byId = new Map()
  const failures = []
  await Promise.all(managedHomes().map(async (home) => {
    try {
      const id = await whoami(home)
      // 同一账号重复登录时只保留一条
      if (!byId.has(id.accountId)) {
        byId.set(id.accountId, { accountId: id.accountId, name: id.name, home })
      }
    } catch (e) {
      failures.push({ home, error: String(e.message || e) })
    }
  }))
  return { accounts: [...byId.values()], failures }
}

function buildTooltip(value, item, periods, name, accountId) {
  const viewer = (value && value.viewer) || {}
  const tip = new vscode.MarkdownString()
  tip.supportHtml = true
  const displayName = name || viewer.user_name || '账号'
  const id = accountId || viewer.account_id
  const product = item && item.product
  const productLabel = product === 'coding-plan-team' ? 'Coding Plan Team' : product === 'coding-plan' || !product ? 'Coding Plan' : product
  tip.appendMarkdown(`**火山方舟 ${escapeHtml(productLabel)}**  \n`)
  tip.appendMarkdown(styledText(displayName, FOREGROUND_COLOR))
  if (id) tip.appendMarkdown(styledText(` · ${id}`, MUTED_COLOR))
  tip.appendMarkdown('\n\n| &nbsp;&nbsp;&nbsp;窗口&nbsp;&nbsp;&nbsp; | &nbsp;&nbsp;&nbsp;已用&nbsp;&nbsp;&nbsp; | &nbsp;&nbsp;&nbsp;重置&nbsp;&nbsp;&nbsp; |\n| :---: | :---: | :---: |\n')
  for (const p of periods) {
    const used = clamp(p.percent)
    const label = WINDOW_LABELS[p.label] || p.label
    tip.appendMarkdown(`| &nbsp;&nbsp;&nbsp;${styledText(label, FOREGROUND_COLOR)}&nbsp;&nbsp;&nbsp; | &nbsp;&nbsp;&nbsp;${styledText(fmtPct(used), usageColor(used))}&nbsp;&nbsp;&nbsp; | &nbsp;&nbsp;&nbsp;${styledText(fmtReset(p.reset_at), MUTED_COLOR)}&nbsp;&nbsp;&nbsp; |\n`)
  }
  tip.appendMarkdown(`\n${styledText('点击刷新 · 账号管理：命令面板执行“Ark: 管理账号（登录/退出）”', MUTED_COLOR)}`)
  return tip
}

function accountFromUsage(value, home) {
  const viewer = (value && value.viewer) || {}
  const cached = readIdentityCache(home)
  const accountId = String(viewer.account_id || (cached && cached.accountId) || '').trim()
  if (!accountId) return null
  const name = String(viewer.user_name || viewer.name || (cached && cached.name) || accountId).trim()
  return { accountId, name, home }
}

/** 每个配置目录只调用一次 usage；账号身份直接复用 viewer，不再额外调用 whoami */
async function queryAccountUsage(home) {
  let value
  try {
    value = await usageWithRetry(home)
  } catch (e) {
    return { home, account: readIdentityCache(home), error: errorText(e) || '未知错误' }
  }

  try {
    const requestError = errorText(value && value.error)
    if (requestError) throw new Error(requestError)
    const plan = pickItem(value)
    const planError = errorText(plan && plan.error)
    if (planError) throw new Error(planError)
    const periods = (plan && Array.isArray(plan.periods)) ? plan.periods : []
    const session = periods.find((p) => p.label === 'session') || periods[0]
    if (!plan) throw new Error('返回结果中没有 Coding Plan 订阅信息')
    if (plan.subscribed === false) throw new Error('该账号未订阅 Coding Plan')
    if (!session) throw new Error('返回结果里没有额度窗口')

    let account = accountFromUsage(value, home)
    if (!account) account = await whoami(home)
    writeIdentityCache(home, account)
    return { home, account, value, plan, periods, session }
  } catch (e) {
    return { home, account: readIdentityCache(home), error: errorText(e) || '未知错误' }
  }
}

async function refreshAll() {
  const homes = managedHomes()
  const multi = homes.length > 1
  const active = new Set()
  const results = await Promise.all(homes.map(queryAccountUsage))
  const successByAccount = new Map()
  for (const r of results) {
    if (r.account && !r.error && !successByAccount.has(r.account.accountId)) {
      successByAccount.set(r.account.accountId, r)
    }
  }
  const accounts = Array.from(successByAccount.values(), (r) => r.account)
  const successIds = new Set(accounts.map((a) => a.accountId))
  const failures = []
  const failedIds = new Set()

  log(`刷新开始：查询 ${homes.length} 个配置目录，成功 ${accounts.length} 个账号`)

  const ensureItem = (accountId) => {
    let item = statusItems.get(accountId)
    if (!item) {
      item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000)
      statusItems.set(accountId, item)
    }
    return item
  }

  for (const r of successByAccount.values()) {
    const account = r.account
    active.add(account.accountId)
    const item = ensureItem(account.accountId)
    const used = clamp(r.session.percent)
    item.text = formatStatus(account, r.session, used, multi)
    setStatusLevel(item, used >= 90 ? 'error' : used >= 60 ? 'warning' : 'ok')
    item.command = 'traeArkUsage.refresh'
    item.tooltip = buildTooltip(r.value, r.plan, r.periods, account.name, account.accountId)
    item.show()
    lastUsage.set(account.home, { value: r.value, plan: r.plan, periods: r.periods, session: r.session, used, at: Date.now() })
    checkThreshold(account, used)
    log(`  ${account.name}(${account.accountId}) 已用 ${fmtPct(used)}`)
  }

  for (const r of results) {
    if (!r.error) continue
    const account = r.account
    if (account && (successIds.has(account.accountId) || failedIds.has(account.accountId))) continue
    if (account) {
      failedIds.add(account.accountId)
      active.add(account.accountId)
      const item = ensureItem(account.accountId)
      const authRequired = isAuthError(r.error)
      const previous = lastUsage.get(r.home)
      const stale = !authRequired && previous && isTransientError(r.error)

      if (stale) {
        item.text = formatStatus(account, previous.session, previous.used, multi).replace('$(zap)', '$(warning)')
        setStatusLevel(item, 'warning')
        const tip = buildTooltip(previous.value, previous.plan, previous.periods, account.name, account.accountId)
        tip.value = `**更新延迟** · 显示 ${fmtReset(new Date(previous.at).toISOString())} 的上次数据；点击条目立即重试。\n\n${tip.value}`
        item.tooltip = tip
        item.command = 'traeArkUsage.refresh'
      } else {
        item.text = `$(warning) ${shortName(account.name)} ${authRequired ? '需重新登录' : '异常'}`
        setStatusLevel(item, authRequired ? 'error' : 'warning')
        item.tooltip = `**查询失败**\n\n${r.error}\n\n${authRequired ? '登录状态已失效，点击此条目打开账号管理并重新登录。' : '点击此条目刷新重试；详细原因见 Ark Usage 输出。'}`
        item.command = authRequired ? 'traeArkUsage.manageAccounts' : 'traeArkUsage.refresh'
        lastUsage.delete(r.home)
      }
      item.show()
    }
    failures.push(r)
    log(`  ${account ? `${account.name}(${account.accountId})` : path.basename(r.home)} 查询失败：${r.error}`)
  }

  // 清理已登出/消失的账号条目及其告警档位
  for (const [id, item] of statusItems) {
    if (!active.has(id)) { item.dispose(); statusItems.delete(id); alertLevel.delete(id) }
  }
  const validHomes = new Set(homes)
  for (const home of lastUsage.keys()) {
    if (!validHomes.has(home)) lastUsage.delete(home)
  }
  if (panel) {
    const panelAccounts = accounts.slice()
    const panelIds = new Set(successIds)
    for (const r of failures) {
      if (r.account && !panelIds.has(r.account.accountId)) {
        panelIds.add(r.account.accountId)
        panelAccounts.push(r.account)
      }
    }
    postAccountList(panelAccounts, failures.filter((r) => !r.account))
  }
}

function refresh() {
  if (refreshPromise) return refreshPromise
  refreshPromise = refreshAll().finally(() => { refreshPromise = undefined })
  return refreshPromise
}

/* ---------------- 登录（auto：broker 优先，必要时原生 SSO 授权码） ---------------- */

function startLoginProcess(home) {
  return new Promise((resolve, reject) => {
    const args = ['auth', 'login', '--no-browser', '--format', 'json']
    const bin = resolveArkcli()
    let child
    try {
      child = cp.spawn(bin, args, { env: buildEnv(home), windowsHide: true, shell: useShell(bin) })
    } catch (e) {
      reject(new Error(sanitizeCliMessage(errorText(e)) || '无法启动 arkcli 登录进程')); return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let advertised = false
    const settleResolve = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const settleReject = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const clearTimer = () => {
      if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
    }
    const postUrl = (url, allowCode) => {
      if (panel) panel.webview.postMessage({ type: 'loginUrl', url, allowCode: !!allowCode })
    }
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (!advertised) {
        const clean = stderr.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
        const m = clean.match(/https:\/\/[^\s]+/)
        if (m) {
          advertised = true
          settleResolve({ child, url: m[0], allowCode: false })
        }
      }
    })
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.on('error', (err) => {
      clearTimer()
      if (loginProcess === child) loginProcess = null
      loginPendingCode = false
      const msg = sanitizeCliMessage(errorText(err)) || '无法启动 arkcli 登录进程'
      log(`登录失败：${msg}`)
      if (!settled) settleReject(new Error(msg))
      else if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
    })
    loginTimer = setTimeout(() => {
      if (loginProcess !== child) return
      clearTimer()
      loginProcess = null
      loginPendingCode = false
      killProcess(child)
      const msg = '登录超时（5 分钟未完成授权）'
      log(msg)
      if (!settled) settleReject(new Error(msg))
      else if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
    }, LOGIN_TIMEOUT_MS)
    child.on('close', (code) => {
      clearTimer()
      const pendingUrl = parseAuthorizePending(stdout) || parseAuthorizePending(stderr)
      if (pendingUrl && loginProcess === child) {
        loginPendingCode = true
        loginProcess = null
        log('登录回退到原生 SSO：等待浏览器授权后粘贴授权码')
        if (!settled) {
          settleResolve({ child, url: pendingUrl, allowCode: true })
        } else {
          postUrl(pendingUrl, true)
        }
        return
      }
      if (loginProcess !== child) {
        if (!settled) settleResolve({ child, url: '', allowCode: false })
        return
      }
      loginProcess = null
      loginPendingCode = false
      if (code === 0) {
        if (!settled) settleResolve({ child, url: '', allowCode: false })
        if (panel) panel.webview.postMessage({ type: 'loginDone' })
        vscode.window.showInformationMessage('Ark 账号登录成功')
        refresh()
      } else {
        const detail = sanitizeCliMessage(stderr) || sanitizeCliMessage(stdout) || `登录进程退出（code ${code}）`
        const msg = `登录失败：${detail}`
        log(msg)
        if (!settled) settleReject(new Error(msg))
        else if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
      }
    })
    loginProcess = child
  })
}

async function beginLogin(home) {
  if (loginProcess || loginPendingCode) {
    vscode.window.showWarningMessage('已有登录流程正在进行，请先完成或取消')
    return
  }
  fs.mkdirSync(home, { recursive: true })
  lastLoginHome = home
  loginPendingCode = false
  ensurePanel()
  panel.webview.postMessage({ type: 'loginStarting' })
  try {
    const { url, allowCode } = await startLoginProcess(home)
    if (!url) return
    if (panel) panel.webview.postMessage({ type: 'loginUrl', url, allowCode: !!allowCode })
    vscode.env.openExternal(vscode.Uri.parse(url))
  } catch (e) {
    const msg = sanitizeCliMessage(errorText(e)) || '登录失败'
    if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
    log(`登录失败：${msg}`)
  }
}

function cmdLogin() {
  const home = path.join(managedRoot(), `acct-${Date.now().toString(36)}`)
  return beginLogin(home)
}

function cmdRelogin(homeName) {
  const home = resolveManagedHome(homeName)
  if (!home) {
    vscode.window.showWarningMessage('未找到该账号配置，请刷新账号列表后重试')
    return
  }
  return beginLogin(home)
}

function cmdCancelLogin() {
  if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
  if (loginProcess) { killProcess(loginProcess); loginProcess = null }
  loginPendingCode = false
  if (panel) panel.webview.postMessage({ type: 'loginCancelled' })
}

/** 原生 SSO 第二阶段：仅当 CLI 返回 authorize_pending 后喂回授权码 */
async function submitCode(home, code) {
  if (loginProcess) {
    const msg = '当前正在等待浏览器授权，请直接完成浏览器授权，无需粘贴授权码'
    if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
    return
  }
  if (!loginPendingCode) {
    const msg = '当前没有待提交的授权码，请先重新发起登录'
    if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
    return
  }
  try {
    await execArk(['auth', 'login', '--no-browser', '--code', code, '--format', 'json'], home, { timeout: 60000 })
    loginPendingCode = false
    if (panel) panel.webview.postMessage({ type: 'loginDone' })
    vscode.window.showInformationMessage('Ark 账号登录成功')
    refresh()
  } catch (e) {
    const msg = sanitizeCliMessage(errorText(e)) || '授权码提交失败'
    log(`登录失败：${msg}`)
    if (panel) panel.webview.postMessage({ type: 'loginFailed', error: msg })
  }
}

async function cmdLogout(accountId) {
  const { accounts } = await listAccounts()
  const target = accounts.find((a) => a.accountId === accountId)
  if (!target) { vscode.window.showWarningMessage('未找到该账号'); return }
  const pick = await vscode.window.showWarningMessage(`确认退出账号 ${target.name}（${target.accountId}）？`, { modal: true }, '退出登录')
  if (pick !== '退出登录') return
  try {
    await execArk(['auth', 'logout'], target.home)
  } catch (e) { /* 即便 cli 报错也清理本地目录 */ }
  try { fs.rmSync(target.home, { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
  vscode.window.showInformationMessage(`已退出 ${target.name}`)
  refresh()
}

/* ---------------- Webview 账号管理面板 ---------------- */

function ensurePanel() {
  if (panel) { panel.reveal(); return panel }
  panel = vscode.window.createWebviewPanel('traeArkUsage.accounts', 'Ark 账号管理', vscode.ViewColumn.Active, {
    enableScripts: true, retainContextWhenHidden: true,
  })
  panel.iconPath = new vscode.ThemeIcon('account')
  panel.webview.html = webviewHtml(panel.webview)
  panel.webview.onDidReceiveMessage(handleWebviewMessage, undefined, contextRef.subscriptions)
  panel.onDidDispose(() => { panel = undefined; cmdCancelLogin() }, null, contextRef.subscriptions)
  return panel
}

async function handleWebviewMessage(msg) {
  if (msg.type === 'ready' || msg.type === 'refreshList') {
    const { accounts, failures } = await listAccounts()
    postAccountList(accounts, failures)
  } else if (msg.type === 'login') {
    cmdLogin()
  } else if (msg.type === 'relogin') {
    return cmdRelogin(msg.homeName)
  } else if (msg.type === 'cancelLogin') {
    cmdCancelLogin()
  } else if (msg.type === 'submitCode') {
    if (lastLoginHome && msg.code) submitCode(lastLoginHome, String(msg.code).trim())
  } else if (msg.type === 'logout') {
    cmdLogout(String(msg.accountId))
  } else if (msg.type === 'openUrl') {
    vscode.env.openExternal(vscode.Uri.parse(msg.url))
  }
}

async function postAccountList(accounts, failures) {
  if (!panel) return
  panel.webview.postMessage({
    type: 'accountList',
    accounts: accounts.map((a) => ({ accountId: a.accountId, name: a.name, homeName: path.basename(a.home) })),
    failures: (failures || []).map((f) => ({ homeName: path.basename(f.home), error: errorText(f.error) })),
  })
}

function webviewHtml(webview) {
  const nonce = getNonce()
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 18px; font-size: 13px; }
  h2 { margin: 0 0 14px; font-weight: 600; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; }
  .meta { min-width: 0; }
  .meta .name { font-weight: 600; font-size: 14px; }
  .meta .id { color: var(--vscode-descriptionForeground); margin-top: 3px; font-size: 12px; }
  .meta .err { word-break: break-word; }
  .actions { display: flex; gap: 8px; flex-shrink: 0; margin-left: 12px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 5px; padding: 6px 14px; cursor: pointer; font-size: 13px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:hover { opacity: .9; }
  .login-box { border: 1px dashed var(--vscode-panel-border); border-radius: 8px; padding: 16px; margin-top: 16px; }
  .login-box a { color: var(--vscode-textLink-foreground); word-break: break-all; }
  .muted { color: var(--vscode-descriptionForeground); }
  .spin { animation: spin 1.2s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  input { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 5px; padding: 7px 9px; margin: 8px 0; }
  .row { display: flex; gap: 8px; margin-top: 8px; }
  .err { color: var(--vscode-errorForeground); margin-top: 8px; }
</style>
</head>
<body>
  <h2>火山方舟账号</h2>
  <div id="list"></div>
  <div class="login-box">
    <div id="loginIdle">
      <div style="font-weight:600;margin-bottom:6px;">添加账号</div>
      <div class="muted" style="margin-bottom:10px;">通过火山引擎 SSO 授权登录，凭据保存在本扩展的独立目录中，各账号相互隔离。</div>
      <button id="btnLogin">登录新账号</button>
    </div>
    <div id="loginBusy" style="display:none;">
      <div style="font-weight:600;"><span class="spin">⟳</span> 等待浏览器授权…</div>
      <div class="muted" style="margin:8px 0;">浏览器应已自动打开；若未打开，请点击下方链接手动访问：</div>
      <a id="loginUrl" href="#"></a>
      <div id="codeArea" style="display:none;">
        <div class="muted" style="margin-top:12px;">请完成浏览器授权，并把页面显示的 base64 授权码粘贴到这里：</div>
        <input id="codeInput" placeholder="粘贴授权码"/>
        <div class="row">
          <button id="btnCode" class="secondary">提交授权码</button>
        </div>
      </div>
      <div class="row">
        <button id="btnCancel" class="secondary">取消登录</button>
      </div>
      <div id="loginErr" class="err" style="display:none;"></div>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi()
  const $ = (id) => document.getElementById(id)
  $('btnLogin').onclick = () => vscode.postMessage({ type: 'login' })
  $('btnCancel').onclick = () => vscode.postMessage({ type: 'cancelLogin' })
  $('btnCode').onclick = () => { const c = $('codeInput').value.trim(); if (c) vscode.postMessage({ type: 'submitCode', code: c }) }
  $('loginUrl').onclick = (e) => { e.preventDefault(); vscode.postMessage({ type: 'openUrl', url: $('loginUrl').href }) }
  window.addEventListener('message', (ev) => {
    const m = ev.data
    if (m.type === 'accountList') renderList(m.accounts, m.failures)
    else if (m.type === 'loginStarting') {
      $('loginIdle').style.display = 'none'
      $('loginBusy').style.display = 'block'
      $('loginErr').style.display = 'none'
      $('codeArea').style.display = 'none'
      $('codeInput').value = ''
      $('loginUrl').href = '#'
      $('loginUrl').textContent = ''
    }
    else if (m.type === 'loginUrl') {
      $('loginUrl').href = m.url
      $('loginUrl').textContent = m.url
      $('codeArea').style.display = m.allowCode ? 'block' : 'none'
    }
    else if (m.type === 'loginDone') { resetLogin(); vscode.postMessage({ type: 'refreshList' }) }
    else if (m.type === 'loginCancelled') { resetLogin() }
    else if (m.type === 'loginFailed') { $('loginErr').textContent = m.error || '登录失败'; $('loginErr').style.display = 'block' }
  })
  function resetLogin(){
    $('loginIdle').style.display='block'
    $('loginBusy').style.display='none'
    $('codeArea').style.display='none'
    $('codeInput').value=''
  }
  function renderList(accounts, failures){
    const el = $('list')
    const failed = failures || []
    if (!accounts.length && !failed.length) { el.innerHTML = '<div class="muted">尚未登录任何账号，点击下方按钮添加。</div>'; return }
    const cards = accounts.map(a =>
      '<div class="card"><div class="meta"><div class="name">' + escapeHtml(a.name) + '</div>' +
      '<div class="id">账号 ID：' + escapeHtml(a.accountId) + '</div></div>' +
      '<div class="actions"><button class="secondary" data-relogin="' + escapeHtml(a.homeName) + '">重新登录</button>' +
      '<button class="secondary" data-logout="' + escapeHtml(a.accountId) + '">退出</button></div></div>')
    const failedCards = failed.map(f =>
      '<div class="card"><div class="meta"><div class="name">账号识别失败</div>' +
      '<div class="id">配置目录：' + escapeHtml(f.homeName) + '</div>' +
      (f.error ? '<div class="err">' + escapeHtml(f.error) + '</div>' : '') + '</div>' +
      '<div class="actions"><button class="secondary" data-relogin="' + escapeHtml(f.homeName) + '">重新登录</button></div></div>')
    el.innerHTML = cards.concat(failedCards).join('')
    el.querySelectorAll('button[data-relogin]').forEach(b => b.onclick = () => vscode.postMessage({ type: 'relogin', homeName: b.dataset.relogin }))
    el.querySelectorAll('button[data-logout]').forEach(b => b.onclick = () => vscode.postMessage({ type: 'logout', accountId: b.dataset.logout }))
  }
  function escapeHtml(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])) }
  vscode.postMessage({ type: 'ready' })
</script>
</body>
</html>`
}

function getNonce() {
  return Array.from({ length: 24 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('')
}

function startTimer() {
  if (refreshTimer) clearInterval(refreshTimer)
  const min = Math.max(1, Number(cfg().get('intervalMinutes', 5)) || 5)
  refreshTimer = setInterval(refresh, min * 60 * 1000)
}

function activate(context) {
  contextRef = context
  migrateLegacyAccounts()
  context.subscriptions.push(
    vscode.commands.registerCommand('traeArkUsage.manageAccounts', () => ensurePanel()),
    vscode.commands.registerCommand('traeArkUsage.login', cmdLogin),
    vscode.commands.registerCommand('traeArkUsage.refresh', refresh),
    vscode.commands.registerCommand('traeArkUsage.openConsole', () => vscode.env.openExternal(vscode.Uri.parse('https://console.volcengine.com/ark'))),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('traeArkUsage')) { startTimer(); refresh() } }),
  )
  refresh()
  startTimer()
}

function deactivate() {
  if (refreshTimer) clearInterval(refreshTimer)
  if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
  if (loginProcess) { killProcess(loginProcess); loginProcess = null }
  loginPendingCode = false
  for (const item of statusItems.values()) item.dispose()
  statusItems.clear()
  if (output) { output.dispose(); output = undefined }
}

module.exports = { activate, deactivate }
