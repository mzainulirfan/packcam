const ORDER_SYNC_BADGES = {
  syncing: {
    text: '…',
    color: '#eab308',
    title: 'Pakti: sinkronisasi pesanan sedang berjalan',
  },
  success: {
    text: '✓',
    color: '#16a34a',
    title: 'Pakti: pesanan berhasil disinkronkan',
  },
  error: {
    text: '!',
    color: '#dc2626',
    title: 'Pakti: sinkronisasi gagal, buka extension untuk detail',
  },
  idle: {
    text: '',
    color: '#64748b',
    title: 'Pakti Shopee Sync',
  },
}

async function setOrderSyncBadge(state) {
  const badge = ORDER_SYNC_BADGES[state] || ORDER_SYNC_BADGES.idle
  await Promise.all([
    chrome.action.setBadgeText({ text: badge.text }),
    chrome.action.setBadgeBackgroundColor({ color: badge.color }),
    chrome.action.setTitle({ title: badge.title }),
  ])
}

chrome.runtime.onInstalled.addListener(() => {
  void setOrderSyncBadge('idle').catch((error) => {
    console.warn('[Pakti] gagal menyiapkan badge extension', error)
  })
})

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'PAKTI_ORDER_SYNC_BADGE') return

  void setOrderSyncBadge(message.state).catch((error) => {
    console.warn('[Pakti] gagal mengubah badge sync', error)
  })
})
