const cacheName = 'wallet-pwa-00e237f49c';
const shell = [
  './index.html', './advanced.html', './wallet-sync.js', './manifest.json',
  './icon-180.png', './icon-192.png', './icon-512.png',
];
const scope = self.registration.scope;
const pages = new Map([
  [scope, new URL('./index.html', scope).href],
  [new URL('./index.html', scope).href, new URL('./index.html', scope).href],
  [new URL('./advanced.html', scope).href, new URL('./advanced.html', scope).href],
]);
const assets = new Set(shell.map((file) => new URL(file, scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) =>
    cache.addAll(shell.map((file) => new Request(new URL(file, scope), { cache: 'reload' })))
    .then(() => self.skipWaiting())));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('wallet-pwa-') && name !== cacheName) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

// 12/9 画面・同期・マニフェストは「ネットが先、圏外なら控え」。控えを先に返すと、新しい版を公開しても
// スマホが古い画面を出し続けた（原因）。ネットが 4 秒返らないときも控えで開く。
const networkWaitMs = 4000;
// index.html は wallet-sync.js から名前を import する。片方だけ新しく届くと import に失敗して白い画面になるので、
// この 2 つは「同じ版の組」として扱う。両方が届いたときだけ新しい組、片方でも時間切れ・失敗なら両方を控えにそろえる。
const pairUrls = ['./index.html', './wallet-sync.js'].map((file) => new URL(file, scope).href);
const pairWindowMs = 15000;
let pair = null;

const bodyWaitMs = 10000;
const limit = (promise, ms) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// 頭が 4 秒で届き、本文も 10 秒で最後まで読めたものだけを「新しい」とする。
// 本文が途中で切れた・止まったときは null（控えを使う）。読み切った複製は捨て、元の応答は控えへ入れる分として残す。
async function fetchFresh(cache, href) {
  try {
    const fresh = await limit(fetch(new Request(href, { cache: 'no-cache' })), networkWaitMs);
    if (!fresh || !fresh.ok) return null;
    await limit(fresh.clone().arrayBuffer(), bodyWaitMs);
    return fresh;
  } catch {}
  return null;
}

// 控えへ入れる。途中で失敗したら入れ替える前の控えに戻し、「新しい画面＋古い同期」のずれを残さない
async function putAll(cache, hrefs, responses) {
  const before = await Promise.all(hrefs.map((href) => cache.match(href)));
  try {
    for (let i = 0; i < hrefs.length; i++) await cache.put(hrefs[i], responses[i]);
    return true;
  } catch {
    for (let i = 0; i < hrefs.length; i++) {
      try { if (before[i]) await cache.put(hrefs[i], before[i]); } catch {}
    }
    return false;
  }
}

function startPair(cache) {
  const next = { completedAt: null };
  next.promise = (async () => {
    const fresh = await Promise.all(pairUrls.map((href) => fetchFresh(cache, href)));
    if (fresh.every(Boolean)) {
      // 両方の本文を読み切れたときだけ、2 つを続けて入れる。入れられなければ元の控えのまま
      return putAll(cache, pairUrls, fresh); // 入れた組から、どちらも控え経由で返す（本文を 2 度読まない）
    }
    return false; // 片方でも欠けたら、両方を古い控えのまま返す
  })().finally(() => {
    next.completedAt = Date.now();
  });
  pair = next;
  return next.promise;
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const page = event.request.mode === 'navigate' && pages.get(url.origin + url.pathname);
  const cached = page || (assets.has(url.href) && url.href);
  if (!cached) return;
  event.respondWith(caches.open(cacheName).then(async (cache) => {
    if (pairUrls.includes(cached)) {
      // 画面を開くたびに新しい組を取りに行く。同期ファイルの要求は、処理中の組か、完了後 15 秒以内の組に相乗りする
      const recent = pair && (pair.completedAt === null || Date.now() - pair.completedAt < pairWindowMs);
      try { await (cached === pairUrls[0] || !recent ? startPair(cache) : pair.promise); } catch {}
      return (await cache.match(cached)) || fetch(event.request);
    }
    const fresh = await fetchFresh(cache, cached);
    if (fresh) {
      try {
        await cache.put(cached, fresh.clone());
        return fresh;
      } catch {}
    }
    return (await cache.match(cached)) || fetch(event.request);
  }));
});
