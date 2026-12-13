const DEFAULT_API_BASE_URL = 'https://api-pakti.zakado.id'
const SHOPEE_ROOT = 'https://seller.shopee.co.id'
const SHOPEE_ORDER_SYNC_URL = `${SHOPEE_ROOT}/portal/sale/order?type=toship&source=processed`
const SHOPEE_SHIPPING_CHAT_URL = `${SHOPEE_ROOT}/portal/sale/order?type=shipping`

const apiBaseUrlInput = document.querySelector('#apiBaseUrl')
const apiKeyInput = document.querySelector('#apiKey')
const configPanel = document.querySelector('#configPanel')
const configForm = document.querySelector('#configForm')
const configHint = document.querySelector('#configHint')
const settingsError = document.querySelector('#settingsError')
const toggleKeyButton = document.querySelector('#toggleKeyButton')
const saveButton = document.querySelector('#saveButton')
const syncButton = document.querySelector('#syncButton')
const prepareShippingChatsButton = document.querySelector('#prepareShippingChatsButton')
const autoPrepareButton = document.querySelector('#autoPrepareButton')
const loadChatJobsButton = document.querySelector('#loadChatJobsButton')
const prepareChatButton = document.querySelector('#prepareChatButton')
const reloadTabButton = document.querySelector('#reloadTabButton')
const retryFailedButton = document.querySelector('#retryFailedButton')
const webchatPanel = document.querySelector('#webchatPanel')
const orderPanel = document.querySelector('#orderPanel')
const startPanel = document.querySelector('#startPanel')
const toolsPanel = document.querySelector('#toolsPanel')
const routeButtons = document.querySelectorAll('[data-route]')
const chatJobList = document.querySelector('#chatJobList')
const chatJobOptions = document.querySelector('#chatJobOptions')
const queueCount = document.querySelector('#queueCount')
const queueEmpty = document.querySelector('#queueEmpty')
const statusPanel = document.querySelector('#statusPanel')
const statusText = document.querySelector('#statusText')

let pendingChatJobs = []
let pageMode = 'loading'
let busy = false
let activeTabUrl = ''

function setStatus(message, tone = 'info') {
  statusText.textContent = message
  statusPanel.dataset.tone = tone
  statusPanel.hidden = !message
}

function isShopeeSellerHostname(hostname) {
  return hostname === 'seller.shopee.co.id' || hostname === 'seller.shopee.com'
}

function getPageMode(value) {
  try {
    const url = new URL(value)
    if (isShopeeSellerHostname(url.hostname)) {
      if (url.pathname.startsWith('/new-webchat/')) return 'webchat'
      if (url.pathname === '/portal/sale/order') {
        const type = url.searchParams.get('type')
        if (type === 'shipping') return 'shipping'
        if (type === 'toship') return url.searchParams.get('source') === 'processed' ? 'toship' : 'toship-watch'
        return 'order-other'
      }
      return 'seller-other'
    }
  } catch {
    // A tab without a readable URL has no Shopee actions.
  }
  return 'unsupported'
}

const pageModes = {
  webchat: { label: 'Shopee Webchat', tone: 'ok' },
  shipping: { label: 'Pesanan Dikirim', tone: 'ok' },
  toship: { label: 'Siap Dikirim · Telah Diproses', tone: 'ok' },
  'toship-watch': { label: 'Siap Dikirim', tone: 'ok' },
  'order-other': { label: 'Daftar pesanan Shopee', tone: 'warn' },
  'seller-other': { label: 'Shopee Seller Center', tone: 'warn' },
  unsupported: { label: 'Di luar Shopee', tone: 'neutral' },
  unavailable: { label: 'Tab tidak terbaca', tone: 'warn' },
}

function applyPageMode(mode) {
  pageMode = mode
  const onWebchat = mode === 'webchat'
  const onOrderPage = ['toship', 'toship-watch', 'shipping', 'order-other'].includes(mode)
  webchatPanel.hidden = !onWebchat
  orderPanel.hidden = !onOrderPage
  startPanel.hidden = onWebchat || onOrderPage
  toolsPanel.hidden = !onWebchat && !onOrderPage && mode !== 'seller-other'
  autoPrepareButton.hidden = !onWebchat
  retryFailedButton.hidden = !onWebchat
  syncButton.hidden = mode !== 'toship'
  prepareShippingChatsButton.hidden = mode !== 'shipping'

  const activeRoute = mode === 'toship-watch' ? 'toship' : mode
  for (const button of routeButtons) {
    if (button.dataset.route === activeRoute) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }

  document.querySelector('#pageModeText').textContent = pageModes[mode].label
  document.querySelector('#pageModeBadge').dataset.tone = pageModes[mode].tone

  if (onOrderPage) {
    document.querySelector('#orderTitle').textContent = mode === 'shipping' ? 'Chat pengiriman' : 'Sinkron pesanan'
    const description = {
      toship: 'Ambil pesanan berstatus Telah Diproses dari halaman ini ke Pakti.',
      'toship-watch': 'Buka Siap Dikirim dari navigasi untuk masuk ke Telah Diproses dan sinkron manual.',
      shipping: 'Masukkan pesanan yang memenuhi syarat dari halaman ini ke antrean chat pengiriman.',
      'order-other': 'Pilih Siap Dikirim untuk sinkron manual atau Pesanan Dikirim untuk menyiapkan chat pengiriman.',
    }
    document.querySelector('#orderDescription').textContent = description[mode]
  }
  updateControls()
}

function updateControls() {
  const webchatReady = pageMode === 'webchat' && !busy
  chatJobList.disabled = !webchatReady
  loadChatJobsButton.disabled = !webchatReady
  autoPrepareButton.disabled = !webchatReady
  retryFailedButton.disabled = !webchatReady
  prepareChatButton.disabled = !webchatReady || !getSelectedChatJob()
  syncButton.disabled = busy || pageMode !== 'toship'
  prepareShippingChatsButton.disabled = busy || pageMode !== 'shipping'
  reloadTabButton.disabled = busy || toolsPanel.hidden
}

async function runAction(action) {
  if (busy) return
  busy = true
  updateControls()
  try {
    await action()
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'Tindakan gagal dijalankan.', 'error')
  } finally {
    busy = false
    updateControls()
  }
}

function getSelectedChatJob() {
  const id = chatJobOptions.querySelector('input:checked')?.value
  return pendingChatJobs.find((job) => job.id === id) ?? null
}

function renderChatJobs(jobs) {
  const previousSelection = getSelectedChatJob()?.id
  pendingChatJobs = jobs
  const selectedId = jobs.some((job) => job.id === previousSelection) ? previousSelection : jobs[0]?.id
  chatJobOptions.replaceChildren()
  queueCount.hidden = false
  queueCount.textContent = jobs.length === 50 ? '50 ditampilkan' : `${jobs.length} menunggu`
  queueEmpty.hidden = jobs.length > 0
  queueEmpty.textContent = 'Antrean bukti kosong.'
  chatJobList.hidden = jobs.length === 0

  for (const job of jobs) {
    const label = document.createElement('label')
    label.className = 'job-option'
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'chatJob'
    input.value = job.id
    input.checked = job.id === selectedId
    const content = document.createElement('span')
    content.className = 'job-content'

    const buyer = document.createElement('strong')
    buyer.className = 'job-buyer'
    buyer.textContent = job.buyerUsername ? `@${job.buyerUsername}` : 'Pembeli belum tersedia'

    const stage = document.createElement('span')
    stage.className = 'job-state'
    const task = job.taskType === 'packing' ? 'Packing' : 'QC'
    stage.textContent = job.status === 'failed' ? `${task} · ulang` : task
    if (job.status === 'failed') stage.dataset.tone = 'warn'

    const meta = document.createElement('span')
    meta.className = 'job-meta'
    meta.textContent = [job.resiNumber, job.orderNumber].filter(Boolean).join(' · ')
    meta.title = meta.textContent

    content.append(buyer, stage, meta)
    label.append(input, content)
    chatJobOptions.append(label)
  }

  updateControls()
}

function normalizeBaseUrl(value) {
  return (value || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '')
}

async function readConfig() {
  const stored = await chrome.storage.sync.get({ apiBaseUrl: DEFAULT_API_BASE_URL, apiKey: '' })
  return { apiBaseUrl: normalizeBaseUrl(stored.apiBaseUrl), apiKey: stored.apiKey || '' }
}

function setKeyVisibility(showing) {
  apiKeyInput.type = showing ? 'text' : 'password'
  toggleKeyButton.textContent = showing ? 'Sembunyikan' : 'Tampilkan'
  toggleKeyButton.setAttribute('aria-pressed', String(showing))
  toggleKeyButton.setAttribute('aria-label', showing ? 'Sembunyikan kunci API' : 'Tampilkan kunci API')
}

async function openSettings() {
  const config = await readConfig()
  apiBaseUrlInput.value = config.apiBaseUrl
  apiKeyInput.value = config.apiKey
  configHint.textContent = config.apiKey ? 'Kunci API tersimpan.' : 'Isi kunci jika backend memerlukan autentikasi extension.'
  settingsError.hidden = true
  setKeyVisibility(false)
  configPanel.showModal()
}

async function saveSettings(event) {
  event.preventDefault()
  saveButton.disabled = true
  settingsError.hidden = true
  try {
    const apiBaseUrl = normalizeBaseUrl(apiBaseUrlInput.value)
    const url = new URL(apiBaseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Gunakan alamat HTTP atau HTTPS tanpa kredensial, parameter, atau fragmen.')
    }
    await chrome.storage.sync.set({ apiBaseUrl, apiKey: apiKeyInput.value.trim() })
    configPanel.close()
    setStatus('Pengaturan tersimpan.', 'success')
    if (pageMode === 'webchat') void loadPendingChatJobs(true)
  } catch (error) {
    settingsError.textContent = error instanceof Error ? error.message : 'Pengaturan gagal disimpan.'
    settingsError.hidden = false
  } finally {
    saveButton.disabled = false
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error('Tab aktif tidak ditemukan.')
  return tab
}

async function openRoute(mode, url) {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://seller.shopee.co.id/*', 'https://seller.shopee.com/*'],
    })
    const existing = tabs.find((tab) => tab.active && getPageMode(tab.url) === mode)
      ?? tabs.find((tab) => getPageMode(tab.url) === mode)
    if (existing?.id) {
      await chrome.tabs.update(existing.id, { active: true })
      if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => undefined)
    } else {
      await chrome.tabs.create({ url })
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'Halaman Shopee gagal dibuka.', 'error')
  }
}

function webchatUrl() {
  try {
    const url = new URL(activeTabUrl)
    if (isShopeeSellerHostname(url.hostname)) return `${url.origin}/new-webchat/conversations`
  } catch {
    // Use the Indonesian Seller Center when no Shopee tab is active.
  }
  return `${SHOPEE_ROOT}/new-webchat/conversations`
}

function updatePaktiOrderSyncBadge(state) {
  void chrome.runtime.sendMessage({ type: 'PAKTI_ORDER_SYNC_BADGE', state }).catch(() => undefined)
}

async function requestApi(path, config, init = {}) {
  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(init.method === 'POST' ? 120000 : 15000),
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { 'X-Pakti-Extension-Key': config.apiKey } : {}),
      ...(init.headers || {}),
    },
  })
  const payload = await response.json().catch(() => null)

  if (!response.ok || !payload?.ok) {
    if (response.status === 401) {
      throw new Error(config.apiKey
        ? 'Kunci API ditolak. Periksa nilainya di Pengaturan.'
        : 'Sesi Pakti tidak tersedia. Masuk ke Pakti atau isi kunci API di Pengaturan.')
    }
    throw new Error(payload?.error || `Permintaan ke Pakti gagal (HTTP ${response.status}).`)
  }

  return payload.data
}

async function requestActiveTab(mode, message) {
  const tab = await getActiveTab()
  if (getPageMode(tab.url) !== mode) {
    throw new Error('Buka halaman Shopee yang sesuai, lalu coba lagi.')
  }

  let response
  try {
    response = await chrome.tabs.sendMessage(tab.id, message)
  } catch (error) {
    if (error instanceof Error && /receiving end does not exist|context invalidated/i.test(error.message)) {
      throw new Error('Muat ulang tab Shopee melalui Alat operasional, lalu coba lagi.')
    }
    throw error
  }
  if (!response?.ok) throw new Error(response?.error || 'Tab Shopee gagal merespons.')
  return response
}

async function syncOrders() {
  await runAction(async () => {
    setStatus('Membaca pesanan di tab aktif…')
    const { orders = [] } = await requestActiveTab('toship', { type: 'PAKTI_EXTRACT_SHOPEE_ORDERS' })
    if (orders.length === 0) {
      setStatus('Tidak ada pesanan yang bisa dibaca pada halaman ini.')
      return
    }

    setStatus(`Menyinkronkan ${orders.length} pesanan…`)
    updatePaktiOrderSyncBadge('syncing')
    try {
      const config = await readConfig()
      const result = await requestApi('/api/import/shopee/orders', config, {
        method: 'POST', body: JSON.stringify({ orders }),
      })
      setStatus(`Sinkron selesai. ${result?.imported ?? 0} baru, ${result?.updated ?? 0} diperbarui, ${result?.skipped ?? 0} dilewati.`, 'success')
      updatePaktiOrderSyncBadge('success')
    } catch (error) {
      updatePaktiOrderSyncBadge('error')
      throw error
    }
  })
}

async function prepareShippingChats() {
  await runAction(async () => {
    setStatus('Memeriksa pesanan yang sudah dikirim…')
    const { data } = await requestActiveTab('shipping', { type: 'PAKTI_PREPARE_VISIBLE_SHIPPING_CHATS' })
    const created = data?.created?.length ?? 0
    const skipped = data?.skipped?.length ?? 0
    if (created === 0) {
      const reason = data?.skipped?.find((item) => item.reason)?.reason
      setStatus(reason || 'Tidak ada chat pengiriman baru untuk pesanan di halaman ini.')
    } else {
      const skippedText = skipped ? ` ${skipped} pesanan dilewati.` : ''
      setStatus(`${created} chat pengiriman masuk antrean.${skippedText} Buka Webchat untuk memprosesnya.`, 'success')
    }
  })
}

async function refreshChatJobs(config) {
  const jobs = await requestApi('/api/chat-sends/pending?preview=1', config)
  renderChatJobs(jobs)
}

async function loadPendingChatJobs(quiet = false) {
  await runAction(async () => {
    if (!quiet) setStatus('Memuat antrean…')
    try {
      await refreshChatJobs(await readConfig())
      if (!quiet) setStatus('')
    } catch (error) {
      if (chatJobList.hidden) queueEmpty.textContent = 'Antrean belum bisa dimuat.'
      throw error
    }
  })
}

async function autoPrepareReadyVideoChats() {
  await runAction(async () => {
    const config = await readConfig()
    setStatus('Menyiapkan bukti QC dan packing hari ini…')
    const result = await requestApi('/api/chat-sends/auto-prepare-ready', config, {
      method: 'POST', body: JSON.stringify({ limit: 5, taskType: 'all' }),
    })
    await refreshChatJobs(config)
    const created = result?.created?.length ?? 0
    const failed = result?.failed?.length ?? 0
    setStatus(failed
      ? `${created} bukti masuk antrean. ${failed} gagal disiapkan.`
      : created ? `${created} bukti masuk antrean.` : 'Tidak ada bukti baru yang perlu diantrekan.',
    failed ? 'warning' : created ? 'success' : 'info')
  })
}

async function prepareShopeeChat() {
  const job = getSelectedChatJob()
  if (!job) return
  await runAction(async () => {
    const config = await readConfig()
    setStatus(`Memproses bukti untuk @${job.buyerUsername}…`)
    try {
      const { job: sentJob } = await requestActiveTab('webchat', { type: 'PAKTI_SEND_CLAIMED_CHAT', id: job.id })
      if (sentJob?.status !== 'sent') throw new Error('Pengiriman bukti belum terkonfirmasi.')
      renderChatJobs(pendingChatJobs.filter((item) => item.id !== job.id))
      setStatus(`Bukti terkirim ke @${sentJob.buyerUsername}.`, 'success')
    } finally {
      await refreshChatJobs(config).catch(() => undefined)
    }
  })
}

async function retryFailedJobs() {
  await runAction(async () => {
    const config = await readConfig()
    setStatus('Memeriksa chat yang gagal…')
    const [videoRecent, shippingRecent] = await Promise.all([
      requestApi('/api/chat-sends/recent?limit=20', config),
      requestApi('/api/shopee/shipping-chat/recent?limit=20', config),
    ])
    const needsReview = (videoRecent ?? []).filter((job) => job.deliveryState === 'unconfirmed').length
    const retriable = (job) => !job.deliveryState && (job.status === 'failed' || job.status === 'cancelled')
    const candidates = [
      ...(videoRecent ?? []).filter(retriable).slice(0, 10).map((job) => `/api/chat-sends/${encodeURIComponent(job.id)}/retry`),
      ...(shippingRecent ?? []).filter(retriable).slice(0, 10).map((job) => `/api/shopee/shipping-chat/${encodeURIComponent(job.id)}/retry`),
    ]
    let retried = 0
    for (const route of candidates) {
      try {
        await requestApi(route, config, { method: 'POST' })
        retried += 1
      } catch {
        // Continue with eligible jobs when an individual retry fails.
      }
    }
    await refreshChatJobs(config)
    const result = retried ? `${retried} chat diantrekan ulang.` : 'Tidak ada chat yang diantrekan ulang.'
    const review = needsReview ? ` Periksa ${needsReview} job di halaman Shopee Pakti.` : ''
    const remaining = candidates.length - retried
    const skipped = remaining ? ` ${remaining} chat gagal diantrekan ulang.` : ''
    setStatus(result + skipped + review, needsReview || remaining ? 'warning' : retried ? 'success' : 'info')
  })
}

async function reloadActiveTab() {
  await runAction(async () => {
    const tab = await getActiveTab()
    await chrome.tabs.reload(tab.id)
    setStatus('Tab Shopee dimuat ulang. Tunggu hingga halaman siap.', 'success')
  })
}

document.querySelector('#settingsButton').addEventListener('click', () => {
  void openSettings().catch(() => setStatus('Pengaturan tidak bisa dibuka.', 'error'))
})
document.querySelector('#closeSettingsButton').addEventListener('click', () => configPanel.close())
configForm.addEventListener('submit', saveSettings)
apiBaseUrlInput.addEventListener('input', () => { settingsError.hidden = true })
toggleKeyButton.addEventListener('click', () => setKeyVisibility(apiKeyInput.type === 'password'))

document.querySelector('#openOrderPageButton').addEventListener('click', () => void openRoute('toship', SHOPEE_ORDER_SYNC_URL))
document.querySelector('#openShippingPageButton').addEventListener('click', () => void openRoute('shipping', SHOPEE_SHIPPING_CHAT_URL))
document.querySelector('#openWebchatButton').addEventListener('click', () => void openRoute('webchat', webchatUrl()))
syncButton.addEventListener('click', syncOrders)
prepareShippingChatsButton.addEventListener('click', prepareShippingChats)
chatJobOptions.addEventListener('change', updateControls)
loadChatJobsButton.addEventListener('click', () => void loadPendingChatJobs())
prepareChatButton.addEventListener('click', prepareShopeeChat)
autoPrepareButton.addEventListener('click', autoPrepareReadyVideoChats)
retryFailedButton.addEventListener('click', retryFailedJobs)
reloadTabButton.addEventListener('click', reloadActiveTab)

void getActiveTab()
  .then((tab) => {
    activeTabUrl = tab.url || ''
    const mode = getPageMode(activeTabUrl)
    applyPageMode(mode)
    if (mode === 'webchat') void loadPendingChatJobs(true)
  })
  .catch(() => applyPageMode('unavailable'))
