/* Tacos Gavilan SM TEG — Official Web Push Service Worker (Mobile iOS/Android PWA + Desktop) */

self.addEventListener('install', (event) => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Tacos Gavilan — Basecamp',
    body: 'Tienes una nueva notificación en Basecamp.',
    url: '/basecamp',
    tag: 'teg-basecamp-alert',
  }

  try {
    if (event.data) {
      const parsed = event.data.json()
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: String(parsed.title || payload.title),
          body: String(parsed.body || payload.body),
          url: String(parsed.url || payload.url),
          tag: String(parsed.tag || payload.tag),
        }
      }
    }
  } catch {
    try {
      const txt = event.data ? event.data.text() : ''
      if (txt) payload.body = txt
    } catch {}
  }

  const options = {
    body: payload.body,
    icon: '/logo.png',
    badge: '/logo.png',
    tag: payload.tag,
    renotify: true,
    vibrate: [180, 80, 180],
    data: {
      url: payload.url,
    },
  }

  event.waitUntil(self.registration.showNotification(payload.title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const rawUrl = (event.notification && event.notification.data && event.notification.data.url) || '/basecamp'
  const targetUrl = rawUrl.startsWith('http') ? rawUrl : new URL(rawUrl, self.location.origin).href

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            return client.navigate(targetUrl).then(() => client.focus()).catch(() => client.focus())
          }
          return client.focus()
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl)
      }
      return undefined
    })
  )
})
