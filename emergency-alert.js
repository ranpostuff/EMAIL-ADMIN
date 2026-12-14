// The room flags drive the banner and toasts. Incident records drive the
// audio independently, including simultaneous reports for the same room.
import { database, acknowledgedSirens, incidents, SCHOOL_FACILITIES, switchView, displayFacilityName } from "./script.js";
import { ref, onValue } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

const classroomsRootRef = ref(database, "classrooms");

let classroomsCache = {}; // facilityId -> { emergency, activeIncidentKey }

// facilityId -> { type: "emergency" } for everything currently active,
// kept across renders so re-firing onValue snapshots (which happen on
// every unrelated field change too) don't create duplicate toasts.
let knownActiveIds = new Set();

document.addEventListener("DOMContentLoaded", () => {
    setupBannerButton();
    setupAlarm();

    onValue(classroomsRootRef, (snapshot) => {
        classroomsCache = snapshot.val() || {};
        recomputeAlertState();
    });
});

function facilityName(facilityId) {
    const facility = SCHOOL_FACILITIES.find((f) => f.id === facilityId);
    return displayFacilityName(facility ? facility.name : facilityId);
}

/* ==========================================================================
   CORE STATE RECOMPUTE
========================================================================== */
function getActiveAlerts() {
    const alerts = []; // { facilityId, type }

    Object.entries(classroomsCache).forEach(([facilityId, entry]) => {
        if (entry && entry.emergency) alerts.push({ facilityId, type: "emergency" });
    });

    return alerts;
}

function recomputeAlertState() {
    const alerts = getActiveAlerts();
    const activeIds = new Set(alerts.map((a) => `${a.type}:${a.facilityId}`));

    // Anything in activeIds that wasn't in knownActiveIds a moment ago is a
    // brand-new emergency -> gets its own toast.
    const newAlerts = alerts.filter((a) => !knownActiveIds.has(`${a.type}:${a.facilityId}`));
    newAlerts.forEach(showToast);

    knownActiveIds = activeIds;

    renderPersistentAlertUI(alerts);
}

/* ==========================================================================
   PERSISTENT OVERLAY (border pulse + banner) — visible on every page
========================================================================== */
function renderPersistentAlertUI(alerts) {
    const overlay = document.getElementById("emergency-alert-overlay");
    const bannerText = document.getElementById("emergency-alert-banner-text");
    if (!overlay) return;

    if (alerts.length === 0) {
        overlay.classList.add("hidden");
        document.body.classList.remove("emergency-alert-active");
        return;
    }

    overlay.classList.remove("hidden");
    document.body.classList.add("emergency-alert-active");

    if (bannerText) {
        const names = alerts.map((a) => facilityName(a.facilityId));
        const label = alerts.length === 1 ? "Active Emergency" : `${alerts.length} Active Emergencies`;
        const roomList = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3} more` : "");
        bannerText.textContent = `${label} \u2014 ${roomList}`;
    }
}

function setupBannerButton() {
    const btn = document.getElementById("emergency-alert-banner-view");
    if (btn) btn.addEventListener("click", () => switchView("campus-map-view"));
}

function showToast(alert) {
    const stack = document.getElementById("emergency-toast-stack");
    if (!stack) return;

    const roomName = facilityName(alert.facilityId);
    const title = "New Emergency";

    const toast = document.createElement("div");
    toast.className = "emergency-toast";
    toast.innerHTML = `
        <div class="emergency-toast-header">
            <span class="emergency-toast-title">${escapeHtml(title)}</span>
            <button type="button" class="emergency-toast-close" aria-label="Dismiss">&times;</button>
        </div>
        <div class="emergency-toast-body">${escapeHtml(roomName)}</div>
        <div class="emergency-toast-actions">
            <button type="button" class="emergency-toast-view-btn">View on Campus Map</button>
        </div>
    `;

    toast.querySelector(".emergency-toast-close").addEventListener("click", () => toast.remove());
    toast.querySelector(".emergency-toast-view-btn").addEventListener("click", () => {
        switchView("campus-map-view");
        toast.remove();
    });

    stack.appendChild(toast);
    setTimeout(() => toast.remove(), 15000); // auto-dismiss; the persistent banner keeps the state visible regardless
}

// Synthesize one seamless second. The phase advances by exactly 1,000
// cycles with two full pitch sweeps. No silent samples between sweeps.
function createSirenBuffer(context) {
    const rate = context.sampleRate;
    const buffer = context.createBuffer(1, rate, rate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < rate; i++) {
        const t = i / rate;
        const phase = 2 * Math.PI * 1000 * t - 120 * Math.sin(4 * Math.PI * t);
        samples[i] = 0.72 * Math.sin(phase) + 0.20 * Math.sin(3 * phase);
    }
    return buffer;
}

function pendingSirens() {
    return incidents.filter(incident => incident.status === "Active" &&
        !incident.helpNotifiedAt && !acknowledgedSirens.has(incident.key));
}

function setupAlarm() {
    const shell = document.querySelector(".app-shell");
    const button = document.getElementById("enable-alarm");
    const acknowledge = document.getElementById("silence-all");
    const Context = window.AudioContext || window.webkitAudioContext;
    const signedIn = () => !shell.classList.contains("hidden");

    // Show audio readiness on every view, even when the sidebar is closed.
    const status = document.createElement("button");
    status.type = "button";
    status.id = "siren-status";
    status.style.cssText = "font-family:inherit; font-size:13px; font-weight:600; padding:6px 10px; margin-top:5px; border-radius:7px; border:1px solid currentColor; background:transparent";
    document.querySelector(".topbar-greeting").append(status);
    const hint = document.querySelector("#push-notif-status + p");
    if (hint) hint.textContent = "For push alerts on iOS 16.4 or later, use Safari → Share → Add to Home Screen and open that icon. Enable notification sounds in iPhone Settings. Continuous sirens require an open dashboard with audio enabled. Check the siren status under your name.";

    let context = null;
    let buffer = null;
    let source = null;
    let testing = false;

    function stop() {
        if (!source) return;
        source.stop();
        source.disconnect();
        source = null;
    }

    function sync() {
        const pending = signedIn() ? pendingSirens() : [];
        // A real report takes over a local sound check, even if the browser
        // temporarily suspends audio. Ending the report must end the test too.
        if (pending.length || !signedIn()) testing = false;
        const needed = pending.length > 0 || testing;
        const ready = context?.state === "running";
        if (!needed) stop();
        if (needed && ready && !source) {
            buffer ??= createSirenBuffer(context);
            source = context.createBufferSource();
            source.buffer = buffer;
            source.loop = true;
            source.connect(context.destination);
            source.start();
        }

        acknowledge.hidden = !needed;
        acknowledge.textContent = testing ? "Stop siren test" :
            pending.length === 1 ? "Acknowledge siren on this device" :
                `Acknowledge all ${pending.length} sirens on this device`;
        const label = !Context ? "Siren unavailable" :
            !ready ? "Tap to enable siren" :
            testing ? "Stop siren test" :
            needed ? "Siren active" : "Siren ready";
        status.textContent = label;
        status.style.color = !ready || needed ? "var(--text-primary)" : "var(--status-safe, #54cf9c)";
        status.disabled = !Context || (ready && !testing);
        status.style.cursor = status.disabled ? "default" : "pointer";
        button.disabled = !Context || pending.length > 0 && ready;
        button.textContent = !Context || needed ? label : "Test siren locally";
    }

    function enable() {
        if (!Context || context?.state === "running") return;
        try {
            if (!context || context.state === "closed") {
                stop();
                buffer = null;
                context = new Context();
                context.onstatechange = sync;
            }
            // Call resume directly within the input event for Safari. A
            // blocked resume can stay pending until the next user gesture.
            context.resume().then(sync, sync);
        } catch (error) {
            console.warn("Siren audio could not start", error);
        }
        sync();
    }

    // Unlock during sign-in, or on the first interaction of a restored
    // session. The alarm never plays behind the sign-in screen.
    function unlock(event) {
        if (event.isTrusted && (signedIn() || event.target.closest?.("#auth-login-form"))) enable();
    }
    document.addEventListener("click", unlock, true);
    document.addEventListener("keydown", unlock, true);
    document.addEventListener("touchend", unlock, {capture: true, passive: true});

    status.addEventListener("click", () => {
        if (testing) testing = false;
        enable();
        sync();
    });
    button.addEventListener("click", () => {
        enable();
        testing = !testing && !pendingSirens().length && context?.state === "running";
        sync();
    });
    acknowledge.addEventListener("click", () => {
        testing = false;
        for (const incident of pendingSirens()) acknowledgedSirens.add(incident.key);
        const room = document.getElementById("btn-acknowledge");
        if (room && acknowledgedSirens.has(room.dataset.key)) {
            room.disabled = true;
            room.textContent = "Siren Acknowledged";
        }
        sync();
    });
    window.addEventListener("rp:siren-change", sync);
    window.addEventListener("rp:incidents-updated", sync);

    function restore() {
        if (signedIn() && !document.hidden) enable();
        sync();
    }
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("pageshow", restore);
    new MutationObserver(() => {
        if (!signedIn()) {
            acknowledgedSirens.clear();
            stop();
            if (context) {
                context.onstatechange = null;
                context.close().catch(() => {});
                context = null;
                buffer = null;
            }
        }
        restore();
    }).observe(shell, { attributes: true, attributeFilter: ["class"] });
    restore();
}

function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = value == null ? "" : String(value);
    return div.innerHTML;
}
