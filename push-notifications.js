import { database, firebaseApp } from "./script.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { ref, set, remove } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getMessaging, getToken, deleteToken } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging.js";

const VAPID_KEY = "BBvuVVAoebHcAJxvpUwpq5wSvPoj8sPMan7ahjkWiP_shS7BPvk_aPmRotI8HDvGkdotvk3AUwh7hg0PcdLKTHw";

const firebaseConfig = {
    apiKey: "AIzaSyDHPzeyaEtVvEvnH1Va81i24tpiCX8Gx-8",
    authDomain: "school-alert-system-8f211.firebaseapp.com",
    databaseURL: "https://school-alert-system-8f211-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "school-alert-system-8f211",
    storageBucket: "school-alert-system-8f211.firebasestorage.app",
    messagingSenderId: "568204675808",
    appId: "1:568204675808:web:1ca3536d31b7dc5db45e85"
};

let messaging = null;
const storageKey = "rp.push.token";
let currentToken = localStorage.getItem(storageKey);

document.addEventListener("DOMContentLoaded", () => {
    const toggle = document.getElementById("push-notif-toggle");
    const status = document.getElementById("push-notif-status");
    if (!toggle || !status) return; // Settings view not on this page

    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (ios || navigator.maxTouchPoints > 0) addScreenControl(status);
    if (ios && !navigator.standalone && !matchMedia("(display-mode: standalone)").matches) {
        toggle.disabled = true;
        status.textContent = "Open from your Home Screen to enable iPhone notifications.";
        return;
    }
    if (!window.isSecureContext || !("PushManager" in window) || !("serviceWorker" in navigator) || !("Notification" in window)) {
        toggle.disabled = true;
        status.textContent = "Status: not supported on this browser/device.";
        return;
    }

    if (ios || navigator.maxTouchPoints > 0) addPhoneTest(toggle, status);

    // Reflect current real-world state on load, without prompting anything.
    if (Notification.permission === "denied") {
        toggle.disabled = true;
        status.textContent = "Status: blocked — notifications were denied for this site in your browser settings.";
    } else {
        status.textContent = Notification.permission === "granted"
            ? "Status: checking this device's saved token..."
            : "Status: off.";
        toggle.checked = false; // token presence, not just permission, decides the real "on" state — resolved below
        if (currentToken && Notification.permission === "granted") enablePush(toggle, status);
        else status.textContent = "Status: off. Enable to register this device.";
    }

    toggle.addEventListener("change", () => {
        if (toggle.checked) {
            enablePush(toggle, status);
        } else {
            disablePush(toggle, status);
        }
    });
});

function getMessagingInstance() {
    if (messaging) return messaging;
    const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
    messaging = getMessaging(app);
    return messaging;
}

async function enablePush(toggle, status) {
    status.textContent = "Requesting permission...";
    toggle.disabled = true;
    try {
        const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
        if (permission !== "granted") {
            toggle.checked = false;
            status.textContent = "Status: permission not granted.";
            return;
        }

        await navigator.serviceWorker.register("/firebase-messaging-sw.js", { updateViaCache: "none" });
        const registration = await navigator.serviceWorker.ready;
        const token = await getToken(getMessagingInstance(), {
            vapidKey: VAPID_KEY,
            serviceWorkerRegistration: registration
        });

        if (!token) {
            toggle.checked = false;
            status.textContent = "Status: couldn't get a device token — try again.";
            return;
        }

        const previous = currentToken;
        await set(ref(database, `fcmTokens/${token}`), {
            createdAt: Date.now(),
            userAgent: navigator.userAgent
        });

        currentToken = token;
        localStorage.setItem(storageKey, token);
        if (previous && previous !== token) remove(ref(database, `fcmTokens/${previous}`)).catch(console.warn);
        toggle.checked = true;
        status.textContent = "Push is on for this device. Your phone controls the notification sound.";
    } catch (error) {
        console.error("[push-notifications] enable failed:", error);
        toggle.checked = false;
        status.textContent = VAPID_KEY.startsWith("PASTE-")
            ? "Status: setup incomplete — add your VAPID key in push-notifications.js (see SETUP-NOTIFICATIONS.md)."
            : "Status: couldn't enable notifications on this device.";
    } finally {
        toggle.disabled = false;
    }
}

async function disablePush(toggle, status) {
    toggle.disabled = true;
    try {
        if (currentToken) {
            await remove(ref(database, `fcmTokens/${currentToken}`));
            await deleteToken(getMessagingInstance()).catch(() => {});
            currentToken = null;
            localStorage.removeItem(storageKey);
        }
        status.textContent = "Status: off.";
    } catch (error) {
        console.error("[push-notifications] disable failed:", error);
        toggle.checked = true;
        status.textContent = "Could not unregister. Try again.";
    } finally {
        toggle.disabled = false;
    }
}

function addPhoneTest(toggle, status) {
    const test = document.createElement("button");
    test.type = "button";
    test.className = "btn btn-resolve";
    test.style.margin = "10px 0";
    test.textContent = "Test phone alert";
    const info = document.createElement("p");
    info.className = "ft-muted";
    info.setAttribute("role", "status");
    info.textContent = "Sends one notification to this device. No school alert or email.";
    status.after(test, info);
    test.addEventListener("click", async () => {
        if (toggle.disabled || !toggle.checked || !currentToken || Notification.permission !== "granted") {
            info.textContent = "Enable push above and wait for confirmation first.";
            return;
        }
        test.disabled = true;
        info.textContent = "Preparing test. Stay here for a moment…";
        try {
            const user = getAuth(firebaseApp).currentUser;
            if (!user) {
                info.textContent = "Sign in again to test alerts.";
                return;
            }
            const id = await user.getIdToken();
            const request = fetch("/api/test-phone-alert", {
                method: "POST", keepalive: true,
                headers: {"Content-Type": "application/json", Authorization: "Bearer " + id},
                body: JSON.stringify({token: currentToken})
            });
            info.textContent = "Go to your Home Screen now. Wait about 10 seconds for the test.";
            const response = await request;
            const result = await response.json();
            info.textContent = response.ok && result.accepted
                ? "Test sent. If it arrived silently, check Sounds, Silent Mode and Focus. If nothing arrived, check notification permissions and your connection."
                : result.error || "Couldn’t send the test. Try again.";
        } catch {
            info.textContent = "Couldn’t confirm the test. Check your connection and try again.";
        } finally {
            test.disabled = false;
        }
    });
}

// Foreground monitoring is opt-in. Never try to keep a hidden page running.
function addScreenControl(status) {
    if (!navigator.wakeLock?.request) return;
    const shell = document.querySelector(".app-shell");
    if (!shell) return;
    const label = document.createElement("label");
    label.className = "settings-toggle-row";
    label.style.marginTop = "14px";
    const box = document.createElement("input");
    box.type = "checkbox";
    label.append(box, "Keep screen awake");
    const note = document.createElement("p");
    note.className = "ft-muted";
    note.setAttribute("role", "status");
    const hint = "Keep the dashboard visible for the continuous siren. Going Home pauses this setting.";
    note.textContent = hint;
    status.after(label, note);

    let lock;
    let pending = false;
    const wanted = () => box.checked && !document.hidden && !shell.classList.contains("hidden");
    async function update() {
        if (shell.classList.contains("hidden")) box.checked = false;
        if (!wanted()) {
            const previous = lock;
            lock = null;
            previous?.release().catch(() => {});
            note.textContent = box.checked ? "Paused while the dashboard is hidden." : hint;
            return;
        }
        if (lock || pending) return;
        pending = true;
        try {
            const acquired = await navigator.wakeLock.request("screen");
            if (!wanted()) {
                acquired.release().catch(() => {});
                return;
            }
            lock = acquired;
            note.textContent = "Screen awake while this dashboard is visible. Check that the siren is ready.";
            acquired.addEventListener("release", () => {
                if (lock !== acquired) return;
                lock = null;
                if (wanted()) {
                    box.checked = false;
                    note.textContent = "Your phone released the screen. Turn this on again to retry.";
                }
            }, {once: true});
        } catch {
            if (wanted()) {
                box.checked = false;
                note.textContent = "Can’t keep the screen awake. Check Low Power Mode.";
            }
        } finally {
            pending = false;
        }
    }
    box.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    new MutationObserver(update).observe(shell, {attributes: true, attributeFilter: ["class"]});
}
