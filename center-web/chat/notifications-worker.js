// Page-triggered only. Return clicks to the originating tab, never open a new session.
self.addEventListener('message', event => {
  const { type, id, body } = event.data ?? {};
  if (type !== 'pibot-reply' || !event.source?.id) return;
  event.waitUntil(self.registration.showNotification('PiBot', {
    body, icon: '/icon.png', data: { clientId: event.source.id, id },
  }));
});

self.addEventListener('notificationclick', event => {
  const { clientId, id } = event.notification.data;
  event.notification.close();
  event.waitUntil(self.clients.get(clientId).then(async client => {
    if (!client) return;
    await client.focus();
    client.postMessage({ type: 'pibot-reply', id });
  }));
});
