/* Rest timer alerts. The page posts { type: "rest-timer", action, endAt }.
   Start and cancel both drop any wait already armed. Start then waits until
   endAt. A visible window owns the alert, so this worker stays quiet when
   clients.matchAll finds one. */
let restGeneration = 0;
let restTimer = 0;
let restRelease = null;

function dropRestWait() {
  restGeneration += 1;
  if (restTimer) {
    clearTimeout(restTimer);
    restTimer = 0;
  }
  if (restRelease) {
    const release = restRelease;
    restRelease = null;
    release();
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "rest-timer") return;

  dropRestWait();
  if (data.action === "cancel") return;

  const endAt = data.endAt;
  if (typeof endAt !== "number") return;

  const generation = restGeneration;
  const delay = Math.max(0, endAt - Date.now());

  event.waitUntil(
    new Promise((resolve) => {
      restRelease = resolve;
      restTimer = setTimeout(() => {
        restTimer = 0;
        restRelease = null;
        void (async () => {
          try {
            if (generation !== restGeneration) return;
            const clients = await self.clients.matchAll({
              type: "window",
              includeUncontrolled: true,
            });
            if (generation !== restGeneration) return;
            const pageVisible = clients.some((client) => client.visibilityState === "visible");
            if (pageVisible) return;
            await self.registration.showNotification("Rest finished", {
              body: "Time for the next set.",
              tag: "workout-rest",
              renotify: false,
              vibrate: [200, 100, 200, 100, 200],
            });
          } catch {
            // The wait still ends. A failed lookup or notification must not reject waitUntil.
          } finally {
            resolve();
          }
        })();
      }, delay);
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const scope = self.registration.scope;
      for (const client of clients) {
        if (client.url.startsWith(scope) && "focus" in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(scope);
    }),
  );
});
