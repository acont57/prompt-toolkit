// StepWise's offline helper (a service worker): keeps a copy of the app's
// own files on the device, so the app opens without a connection. The page
// is always fetched fresh when online, so a new version shows right away;
// the copy is only used offline. Files from elsewhere (Firebase sign-in and
// sync) always go to the network and are never kept.

const CACHE = "stepwise-v1";
// The app's code and styles have a new name in each version, so a kept copy
// never goes stale; only the newest are kept.
const MAX_ASSETS = 30;

// The page and every file it loads are kept as soon as the helper starts,
// since the first visit fetched them before it was running; without this,
// opening offline right after installing would show a blank screen.
async function keepThePage() {
  const cache = await caches.open(CACHE);
  const response = await fetch("./");
  const page = await response.clone().text();
  await cache.put(new URL("./", self.registration.scope).href, response);
  const files = [...page.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g)].map((match) => match[1]);
  await cache.addAll(files);
}

self.addEventListener("install", (event) => {
  event.waitUntil(keepThePage());
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

async function keep(request, response) {
  const cache = await caches.open(CACHE);
  await cache.put(request, response);
  const assets = (await cache.keys()).filter((kept) => new URL(kept.url).pathname.includes("/assets/"));
  await Promise.all(assets.slice(0, Math.max(0, assets.length - MAX_ASSETS)).map((old) => cache.delete(old)));
}

// Online: the latest, and keep a copy. Offline: the copy. StepWise is one
// page, so every visit to it is kept as one copy, the newest, whatever the
// address ends with.
async function latestOrKept(request) {
  const key = request.mode === "navigate" ? new URL("./", self.registration.scope).href : request;
  try {
    const response = await fetch(request);
    if (response.ok) {
      await keep(key, response.clone());
    }
    return response;
  } catch (error) {
    const kept = await caches.match(key);
    if (kept) {
      return kept;
    }
    throw error;
  }
}

async function keptOrFetched(request) {
  const kept = await caches.match(request);
  if (kept) {
    return kept;
  }
  const response = await fetch(request);
  if (response.ok) {
    await keep(request, response.clone());
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }
  event.respondWith(url.pathname.includes("/assets/") ? keptOrFetched(request) : latestOrKept(request));
});

// The morning reminder, sent by the hourly job (reminders/send.ts) through
// Firebase Cloud Messaging, which wraps what was sent in "data". A push must
// always show something, or an iPhone stops delivering them.
function readReminder(event) {
  try {
    const sent = event.data?.json() ?? {};
    const fields = sent.data ?? sent.notification ?? {};
    if (typeof fields.title === "string" && typeof fields.body === "string") {
      return { title: fields.title, body: fields.body };
    }
  } catch {
    // Not what the job sends: fall through to the plain reminder.
  }
  return { title: "StepWise", body: "Open StepWise to see today's steps." };
}

self.addEventListener("push", (event) => {
  const { title, body } = readReminder(event);
  event.waitUntil(
    self.registration.showNotification(title, { body, icon: "./icons/icon-192.png", tag: "stepwise-reminder" }),
  );
});

// Tapping the reminder opens StepWise, or brings it forward if it's open.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((client) => client.url.startsWith(self.registration.scope));
      return open ? open.focus() : self.clients.openWindow(self.registration.scope);
    }),
  );
});
