// FCM delivers a JSON Web Push payload. Use a single native handler so
// notification display also works when the browser suspends an open tab.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("push", event => {
    let data;
    try { data = event.data.json().data; } catch {}
    const soundCheck = data?.kind === "device-sound-check";
    const key = data?.incidentKey;
    event.waitUntil(self.registration.showNotification(
        soundCheck ? "RescuePriority · Sound test" :
            data?.test === "true" ? "[TEST] RescuePriority" : "RescuePriority Alert", {
            body: soundCheck ? "Test only. No incident was reported." :
                "Open the dashboard to review the incident.",
            icon: "/favicon-192.png",
            tag: key ? "incident-" + key : undefined,
            requireInteraction: !soundCheck,
            silent: false,
            vibrate: [500, 200, 500, 200, 500]
        }
    ));
});

self.addEventListener("notificationclick", event => {
    event.notification.close();
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const dashboard = windows.find(client => ["/", "/index.html"].includes(new URL(client.url).pathname));
        if (dashboard) return dashboard.focus();
        return self.clients.openWindow("/");
    })());
});
