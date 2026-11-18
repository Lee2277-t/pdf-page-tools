/* 发布构建会写入完整程序资源表及内容版本。缓存不接收文档或处理结果。 */
const PREFIX = 'pt-shell:' + self.registration.scope + ':';
const CACHE = PREFIX + '__BUILD_HASH__';
const SHELL = /* __SHELL__ */;
const urls = SHELL.map(name => new URL(name, self.location.href).href);
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(urls)));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  var key = event.request.url;
  if (key === self.registration.scope) key = new URL('index.html', self.location.href).href;
  if (!urls.includes(key)) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(event.request);
      if (response.ok) await (await caches.open(CACHE)).put(key, response.clone());
      return response;
    } catch (error) {
      const response = await caches.match(key);
      if (response) return response;
      throw error;
    }
  })());
});
