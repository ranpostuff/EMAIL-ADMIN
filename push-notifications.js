import { database } from "./script.js";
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

        await navigator.serviceWorker.register("/firebase-messaging-sw.js");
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
        status.textContent = "Status: on for this device.";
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
