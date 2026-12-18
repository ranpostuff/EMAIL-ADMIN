/* ==========================================================================
   RESCUEPRIORITY - ANALYTICS / GRAPHS
   ----------------------------------------------------------------------
   Reuses the existing `database` instance from script.js (so this does NOT
   initialize a second Firebase app). It DOES set up its own read-only
   onValue() listener on /incidents — deliberately, not via a cross-module
   live-binding import — because relying on script.js's internal `incidents`
   variable proved unreliable (the Incident Log, which reads that variable
   directly inside script.js, stayed in sync; this file, reading it through
   an ES import, did not always see updates). A dedicated listener here is
   simpler to reason about and guaranteed to match Firebase's actual state.
   /incidents already has ".read: true" in the Firebase rules, so this needs
   no rule changes.

   script.js dispatches one plain DOM event this file listens for:
     - "rp:analytics-view-activated" -> fired the moment the Analytics tab
                                         is opened (so charts are built with
                                         correct canvas dimensions the first
                                         time, instead of while hidden)
========================================================================== */

import { getAuth } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { firebaseApp, database, SCHOOL_FACILITIES, isClassroomFacility, displayFacilityName } from "./script.js";
import { sectionsState, studentsState } from "./students.js";
import { ref, onValue, get, runTransaction } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

const incidentsRootRef = ref(database, "incidents");
let incidents = [];

// Names of facilities that are actual classrooms (grade-level + section),
// as opposed to offices/support facilities (Faculty/Facility Room,
// Principal's Office, Clinic, Library, etc). Used to keep classroom-only
// visualizations (Classroom Activity, By Classroom) from being diluted by
// non-classroom facilities that happen to share the incident stream.
const CLASSROOM_NAMES = new Set(
    SCHOOL_FACILITIES.filter(isClassroomFacility).map(f => displayFacilityName(f.name))
);
function isClassroomIncident(inc) {
    return CLASSROOM_NAMES.has(safeClassroomName(inc));
}

function setupIncidentsListener() {
    onValue(
        incidentsRootRef,
        (snapshot) => {
            const data = snapshot.val() || {};
            incidents = Object.keys(data).map(key => ({ key, ...data[key] }));
            liveState = "Shared history";
            hasLiveSnapshot = true;
            updateBadges();
            if (!filePreview) refreshAnalytics();
            buildOrUpdateHomeCharts();
            buildOrUpdateCommandCenterCharts();
        },
        (error) => {
            hasLiveSnapshot=false;
            liveState = "Firebase unavailable · Open a JSON file to preview it";
            if (!filePreview) refreshAnalytics();
            console.error("[analytics listener] Firebase read failed:", error.code, error.message);
        }
    );
}

function setupSectionRiskRefreshTriggers() {
    ["sections", "students"].forEach((path) => {
        onValue(ref(database, path), () => queueMicrotask(() => { if (!filePreview) refreshAnalytics(); }));
    });
}

/* ==========================================================================
   CHART INSTANCES (created once, then updated in place)
========================================================================== */
const charts = {
    volume: null,
    activeResolved: null,
    classroom: null,
    resolution: null,
    timeOfDay: null,
    sectionRisk: null,
    homeClassroom: null,
    homeStatus: null,
    ccActivity: null
};

let chartsBuilt = false;
let homeChartsBuilt = false;
let ccChartsBuilt = false;
let currentPeriod = "daily";
let ccActivityPeriod = "daily";

// How many periods (days / weeks / months, depending on ccActivityPeriod)
// the Incident Trend window is shifted back from "now". 0 = the normal
// trailing window ending today. Lets the < / > controls scroll back to
// earlier dates instead of the chart being stuck on a fixed cutoff.
let ccActivityOffset = 0;

/* ==========================================================================
   THEME COLORS (read from the existing CSS variables in style.css so this
   file never hard-codes a palette that could drift from the rest of the app)
========================================================================== */
function themeColor(varName, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return value || fallback;
}

// Converts a theme hex color (e.g. "#FF66C4") to an rgba() string so charts
// can apply a subtle transparency without introducing a color outside the
// existing --accent-pink family.
function withAlpha(hex, alpha) {
    const clean = String(hex).replace("#", "");
    const full = clean.length === 3 ? clean.split("").map(c => c + c).join("") : clean;
    const value = parseInt(full, 16);
    if (!Number.isFinite(value)) return hex;
    const r = (value >> 16) & 255;
    const g = (value >> 8) & 255;
    const b = value & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getPalette() {
    return {
        pink: themeColor("--accent-pink", "#FF66C4"),
        pinkDark: themeColor("--accent-pink-dark", "#C2368F"),
        pinkSoft: themeColor("--accent-pink-soft", "#FFD6EC"),
        pinkLightest: themeColor("--accent-pink-lightest", "#FFF3FA"),
        safe: themeColor("--status-safe","#0E8F4E"),
        warning: themeColor("--status-warning","#A6720C"),
        emergency: themeColor("--status-emergency","#D92D20"),
        textPrimary: themeColor("--text-primary", "#1C1720"),
        textSecondary: themeColor("--text-secondary", "#6B6470"),
        border: themeColor("--border-color", "#E4E1E6"),
        bgCard: themeColor("--bg-card", "#FFFFFF"),
        fontFamily: "'Poppins', system-ui, sans-serif"
    };
}

/* ==========================================================================
   DATA ROBUSTNESS
   Filters raw incident records down to entries analytics can safely use.
   Never throws — a malformed record is simply excluded, not fatal.
========================================================================== */
function getValidIncidents() {
    if (!Array.isArray(incidents)) return [];

    return incidents.filter(inc => {
        if (!inc || typeof inc !== "object") return false;
        const ts = Number(inc.timestamp);
        return Number.isFinite(ts) && ts > 0;
    });
}

function safeClassroomName(inc) {
    const raw = (inc.classroom && String(inc.classroom).trim()) || "Unknown";
    return displayFacilityName(raw);
}

function safeStatus(inc) {
    return inc.status === "Active" || inc.status === "Resolved" ? inc.status : "Unknown";
}

/* ==========================================================================
   KPI CALCULATIONS
========================================================================== */
function computeKpis(validIncidents) {
    const total = validIncidents.length;
    const active = validIncidents.filter(inc => safeStatus(inc) === "Active").length;
    const resolved = validIncidents.filter(inc => safeStatus(inc) === "Resolved").length;

    const resolutionDurations = validIncidents
        .filter(inc => safeStatus(inc) === "Resolved" && Number.isFinite(Number(inc.resolvedAt)) && Number(inc.resolvedAt) > Number(inc.timestamp))
        .map(inc => Number(inc.resolvedAt) - Number(inc.timestamp));

    let avgResolutionLabel = "Not enough data";

    if (resolutionDurations.length > 0) {
        const avgMs = resolutionDurations.reduce((sum, d) => sum + d, 0) / resolutionDurations.length;
        const avgMinutes = avgMs / 60000;

        if (avgMinutes < 60) {
            avgResolutionLabel = `${avgMinutes.toFixed(1)} min`;
        } else {
            const hours = Math.floor(Math.round(avgMinutes) / 60);
            const mins = Math.round(avgMinutes) % 60;
            avgResolutionLabel = `${hours}h ${mins}m`;
        }
    }

    return { total, active, resolved, avgResolutionLabel };
}

function renderKpis(kpis) {
    setText("kpi-total-incidents", kpis.total);
    setText("kpi-active-incidents", kpis.active);
    setText("kpi-resolved-incidents", kpis.resolved);
    setText("kpi-avg-resolution", kpis.avgResolutionLabel);
}

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

/* ==========================================================================
   ANALYTICS TIME BUCKETS (Daily / Weekly / Monthly)
   Shared by both time-series charts on the Analytics page — Incident Volume
   and Active vs. Resolved — so they always plot against identical x-axis
   buckets and stay visually comparable when the period control changes.
   (Independent from the Command Center's buildActivitySeries below, which
   intentionally uses its own shorter window — see the comment there.)
========================================================================== */
// Only Analytics may read the preview. The map, alarms, incident log and
// Command Center always read the original Firebase listener's incidents.
const DAY = 86400000;
const PH = 8 * 3600000;
const asDay = ts => new Date(Number(ts) + PH).toISOString().slice(0,10);
const midnight = date => Date.parse(date + "T00:00:00Z");
const iso = ms => new Date(ms).toISOString().slice(0,10);
const monthStart = (key, offset = 0) => Date.UTC(+key.slice(0,4), +key.slice(5,7)-1+offset, 1);
const phLabel = (key, opts) => new Date(midnight(key)).toLocaleDateString("en-US", {...opts, timeZone:"UTC"});
const fullDate = key => phLabel(key, {day:"numeric", month:"short",year:"numeric"});
const monthName = key => phLabel(key+"-01", {month:"long", year:"numeric"});
const byId = id => document.getElementById(id);
function calendarMonth(key) {
    return {from:key+"-01",to:iso(monthStart(key,1)-DAY)};
}
const currentMonth = () => asDay(Date.now()).slice(0,7);
let filePreview = null, selectedRange = calendarMonth(currentMonth()), chartRange, fileRequest = 0;
let latestRows = [], hasLiveSnapshot = false;
let liveState = "Connecting to Firebase…";

function inRange(ts) {
    return !selectedRange || (Number(ts) >= midnight(selectedRange.from)-PH &&
        Number(ts) < midnight(selectedRange.to)+DAY-PH);
}

function analyticsRows() {
    const source = filePreview ? filePreview.rows : getValidIncidents().filter(r=>Number(r.timestamp)>=Date.UTC(2000,0,1)-PH && Number(r.timestamp)<Date.UTC(2100,0,1)-PH);
    chartRange = selectedRange;
    const rows = source.filter(r => inRange(r.timestamp));
    latestRows = rows;
    renderTools(rows,source);
    return rows;
}

// Calendar arithmetic uses UTC on shifted Manila dates. Weekly buckets start
// on Sunday. Partial weeks never include records outside the selected range.
function buildAnalyticsPeriodBuckets(period, range=chartRange) {
    const start = midnight(range.from), end = midnight(range.to);
    function bucket(d) {
        if (period === "monthly") return monthStart(iso(d));
        if (period === "weekly") return d - new Date(d).getUTCDay()*DAY;
        return d;
    }
    const keys = [], labels = [];
    const format = new Intl.DateTimeFormat("en-US", {timeZone:"UTC",month:"short",
        ...(period === "monthly" ? {year:"numeric"} : {day:"numeric", ...(end-start>365*DAY ? {year:"2-digit"} : {})})});
    for (let d = bucket(start); d <= end;) {
        keys.push(d);
        const next = period === "monthly" ? monthStart(iso(d),1) : d + (period==="weekly" ? 7 : 1)*DAY;
        let label = format.format(Math.max(d,start));
        if (period==="weekly" && Math.max(start,d)<Math.min(end,next-DAY)) label += " – "+format.format(Math.min(end,next-DAY));
        labels.push(label);
        d = next;
    }
    return {keys, labels, bucketKeyForTimestamp: ts => bucket(midnight(asDay(ts)))};
}

/* ==========================================================================
   INCIDENT VOLUME OVER TIME (Daily / Weekly / Monthly)
   Total incident count per bucket — the Analytics page's primary trend.
========================================================================== */
function buildVolumeSeries(validIncidents, period) {
    const buckets = buildAnalyticsPeriodBuckets(period);
    const counts = new Map(buckets.keys.map(k => [k, 0]));

    validIncidents.forEach(inc => {
        const key = buckets.bucketKeyForTimestamp(Number(inc.timestamp));
        if (counts.has(key)) counts.set(key, counts.get(key) + 1);
    });

    return { labels: buckets.labels, data: buckets.keys.map(k => counts.get(k)) };
}

/* ==========================================================================
   ACTIVE VS RESOLVED OVER TIME (Daily / Weekly / Monthly)
   Splits each bucket by the incident's CURRENT status, so the pair of lines
   shows whether resolution is keeping pace with incoming incidents rather
   than just repeating the total-volume count.
========================================================================== */
function buildActiveResolvedSeries(validIncidents, period) {
    const buckets = buildAnalyticsPeriodBuckets(period);
    const active = new Map(buckets.keys.map(k => [k, 0]));
    const resolved = new Map(buckets.keys.map(k => [k, 0]));

    validIncidents.forEach(inc => {
        const key = buckets.bucketKeyForTimestamp(Number(inc.timestamp));
        if (!active.has(key)) return;
        const status = safeStatus(inc);
        if (status === "Active") active.set(key, active.get(key) + 1);
        else if (status === "Resolved") resolved.set(key, resolved.get(key) + 1);
    });

    return {
        labels: buckets.labels,
        activeData: buckets.keys.map(k => active.get(k)),
        resolvedData: buckets.keys.map(k => resolved.get(k))
    };
}

/* ==========================================================================
   BY CLASSROOM
   Kept exactly as-is (sorted descending, top 12) — the Command Center's
   Classroom Activity list and the Dashboard's classroom chart both depend
   on this order and slice count, so it is not touched here.
========================================================================== */
function buildClassroomSeries(validIncidents) {
    const counts = new Map();
    validIncidents.filter(isClassroomIncident).forEach(inc => {
        const name = safeClassroomName(inc);
        counts.set(name, (counts.get(name) || 0) + 1);
    });

    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    return {
        labels: sorted.map(([name]) => name),
        data: sorted.map(([, count]) => count)
    };
}

/* ==========================================================================
   TOP CLASSROOMS (Analytics — horizontal bar, top 5)
========================================================================== */
function buildTopClassroomsSeries(validIncidents, limit = 5) {
    const {labels, data} = buildClassroomSeries(validIncidents);
    return {labels: labels.slice(0,limit), data: data.slice(0,limit)};
}

/* ==========================================================================
   TIME OF DAY (grouped operational periods, Asia/Manila local hour)
   Grouped into Morning / Afternoon / Evening / Night rather than 24 raw
   hourly bars — easier to read at a glance and answers the operational
   question ("when do incidents happen?") without the noise of hour-by-hour
   granularity a school-hours dataset doesn't really need.
========================================================================== */
const TIME_OF_DAY_PERIODS = [
    { label: "Morning", start: 6, end: 11 },    // 6:00 AM – 11:59 AM
    { label: "Afternoon", start: 12, end: 16 }, // 12:00 PM – 4:59 PM
    { label: "Evening", start: 17, end: 20 },   // 5:00 PM – 8:59 PM
    { label: "Night", start: 21, end: 5 }       // 9:00 PM – 5:59 AM (wraps past midnight)
];

function buildTimeOfDaySeries(validIncidents) {
    const counts = new Array(TIME_OF_DAY_PERIODS.length).fill(0);

    validIncidents.forEach(inc => {
        const hour = new Date(Number(inc.timestamp) + PH).getUTCHours();
        const index = TIME_OF_DAY_PERIODS.findIndex(p => p.start <= p.end
            ? (hour >= p.start && hour <= p.end)
            : (hour >= p.start || hour <= p.end));
        if (index >= 0) counts[index]++;
    });

    return { labels: TIME_OF_DAY_PERIODS.map(p => p.label), data: counts };
}

/* ==========================================================================
   RESOLUTION TIME DISTRIBUTION
   Buckets real (resolvedAt - timestamp) durations for Resolved incidents
   only — unresolved incidents have no duration and are excluded rather
   than guessed at. Colored bucket-by-bucket with the app's existing
   semantic status colors (fast = safe green, slow = emergency red) so the
   chart reads as a performance signal, not just another bar chart.
========================================================================== */
const RESOLUTION_BUCKETS = [
    { label: "< 5 min", max: 5 },
    { label: "5–10 min", max: 10 },
    { label: "10–20 min", max: 20 },
    { label: "20–30 min", max: 30 },
    { label: "30–60 min", max: 60 },
    { label: "> 60 min", max: Infinity }
];

function buildResolutionDistribution(validIncidents) {
    const counts = new Array(RESOLUTION_BUCKETS.length).fill(0);

    const durationsMinutes = validIncidents
        .filter(inc => safeStatus(inc) === "Resolved" && Number.isFinite(Number(inc.resolvedAt)) && Number(inc.resolvedAt) > Number(inc.timestamp))
        .map(inc => (Number(inc.resolvedAt) - Number(inc.timestamp)) / 60000);

    durationsMinutes.forEach(mins => {
        const idx = RESOLUTION_BUCKETS.findIndex(b => mins < b.max);
        counts[idx >= 0 ? idx : RESOLUTION_BUCKETS.length - 1]++;
    });

    return {
        labels: RESOLUTION_BUCKETS.map(b => b.label),
        data: counts,
        hasData: durationsMinutes.length > 0
    };
}

/* ==========================================================================
   STATUS DISTRIBUTION
   Still used by the Command Center's status doughnut/rows and the Dashboard
   status chart — the standalone Status chart on the Analytics page itself
   was removed (redundant with the KPI row + Active vs. Resolved trend), but
   this builder remains needed elsewhere.
========================================================================== */
function buildStatusSeries(validIncidents) {
    const active = validIncidents.filter(inc => safeStatus(inc) === "Active").length;
    const resolved = validIncidents.filter(inc => safeStatus(inc) === "Resolved").length;
    return { labels: ["Active", "Resolved"], data: [active, resolved] };
}

function buildSectionRiskSeries(validIncidents, limit = 8) {
    if (filePreview) return {labels:[], incidentData:[], hasData:false};
    const rows = Object.entries(sectionsState).map(([id, section]) => {
        const room = SCHOOL_FACILITIES.find(f => f.id === section?.facilityId)?.name;
        const ids = new Set(Object.keys(studentsState).filter(k => studentsState[k]?.sectionId === id));
        const incidentCount = validIncidents.filter(inc =>
            ids.has(inc.studentId) || (room && inc.roomWide && inc.classroom === room)).length;
        return {label:section?.name || "Unnamed", incidentCount};
    });

    const sorted = rows
        .filter((r) => r.incidentCount > 0)
        .sort((a, b) => b.incidentCount - a.incidentCount)
        .slice(0, limit);

    return {
        labels: sorted.map((r) => r.label),
        incidentData: sorted.map((r) => r.incidentCount),
        hasData: sorted.length > 0
    };
}

/* ==========================================================================
   EMPTY-STATE HELPERS
========================================================================== */
function toggleEmptyNote(id, isEmpty) {
    const note = document.getElementById(id);
    if (note) note.classList.toggle("hidden", !isEmpty);
}

/* ==========================================================================
   CHART BUILD / UPDATE
   Charts are created once (chartsBuilt flag) and updated in place afterward
   — this keeps Firebase-driven re-renders cheap and avoids flicker.
========================================================================== */
function buildOrUpdateCharts() {
    const validIncidents = analyticsRows();
    if(filePreview?.paper) return;

    // KPIs never depend on Chart.js — render them first, unconditionally,
    // so a blocked/failed CDN never blanks out the numbers.
    renderKpis(computeKpis(validIncidents));

    if (typeof Chart === "undefined") {
        // Chart.js failed to load (e.g. CDN blocked on this network).
        // KPIs above still rendered; skip only the graphs themselves.
        return;
    }

    const palette = getPalette();

    const volume = buildVolumeSeries(validIncidents, currentPeriod);
    const activeResolved = buildActiveResolvedSeries(validIncidents, currentPeriod);
    const topClassrooms = buildTopClassroomsSeries(validIncidents);
    const resolution = buildResolutionDistribution(validIncidents);
    const timeOfDay = buildTimeOfDaySeries(validIncidents);
    const sectionRisk = buildSectionRiskSeries(validIncidents);

    toggleEmptyNote("chart-volume-empty", validIncidents.length === 0);
    toggleEmptyNote("chart-active-resolved-empty", validIncidents.length === 0);
    toggleEmptyNote("chart-classroom-empty", !topClassrooms.data.length);
    toggleEmptyNote("chart-resolution-empty", !resolution.hasData);
    toggleEmptyNote("chart-timeofday-empty", validIncidents.length === 0);
    toggleEmptyNote("chart-section-risk-empty", !sectionRisk.hasData);

    Chart.defaults.animation = false;
    Chart.defaults.font.family = palette.fontFamily;
    Chart.defaults.color = palette.textSecondary;

    if (!chartsBuilt) {
        // Defensive: if a chart instance somehow already exists on one of
        // these canvases (e.g. a duplicate build call slipped through),
        // destroy it first — Chart.js throws if you construct a new chart
        // on a canvas that's already in use.
        ["chart-volume", "chart-active-resolved", "chart-classroom", "chart-resolution", "chart-timeofday", "chart-section-risk"].forEach(id => {
            const canvas = document.getElementById(id);
            const existing = canvas && Chart.getChart(canvas);
            if (existing) existing.destroy();
        });

        drawDailyChart(volume,palette);

        charts.activeResolved = new Chart(document.getElementById("chart-active-resolved"), {
            type: "line",
            data: {
                labels: activeResolved.labels,
                datasets: [
                    {
                        label: "Active",
                        data: activeResolved.activeData,
                        borderColor: palette.emergency,
                        backgroundColor: palette.emergency,
                        borderWidth: 2,
                        tension: 0,
                        pointRadius: 0, pointHoverRadius: 4,
                        pointBackgroundColor: palette.emergency
                    },
                    {
                        label: "Resolved",
                        data: activeResolved.resolvedData,
                        borderColor: palette.safe,
                        backgroundColor: palette.safe,
                        borderWidth: 2,
                        tension: 0,
                        pointRadius: 0, pointHoverRadius: 4,
                        pointBackgroundColor: palette.safe
                    }
                ]
            },
            options: activeResolvedLineOptions(palette)
        });

        charts.classroom = new Chart(document.getElementById("chart-classroom"), {
            type: "bar",
            data: {
                labels: topClassrooms.labels,
                datasets: [{ label: "Incidents", data: topClassrooms.data, backgroundColor: palette.pink, maxBarThickness: 28, borderRadius: 4 }]
            },
            options: hBarOptions(palette)
        });

        charts.resolution = new Chart(document.getElementById("chart-resolution"), {
            type: "bar",
            data: {
                labels: resolution.labels,
                datasets: [{
                    label: "Resolved Incidents",
                    data: resolution.data,
                    backgroundColor: palette.pink,
                    maxBarThickness: 28, borderRadius: 4
                }]
            },
            options: hBarOptions(palette)
        });

        charts.timeOfDay = new Chart(document.getElementById("chart-timeofday"), {
            type: "bar",
            data: {
                labels: timeOfDay.labels,
                datasets: [{ label: "Incidents", data: timeOfDay.data, backgroundColor: palette.pinkDark, maxBarThickness: 28, borderRadius: 4 }]
            },
            options: hBarOptions(palette)
        });

        charts.sectionRisk = new Chart(document.getElementById("chart-section-risk"), {
            type: "bar",
            data: {
                labels: sectionRisk.labels,
                datasets: [
                    { label: "Incidents", data: sectionRisk.incidentData, backgroundColor: palette.pink, maxBarThickness: 28, borderRadius: 4 },
                ]
            },
            options: sectionRiskBarOptions(palette)
        });

        chartsBuilt = true;
    } else {
        const fills=prepareDailyBars(volume);
        if(charts.volume.config.type==="bar") charts.volume.data.datasets[0].backgroundColor=fills;
        updateDataset(charts.volume, volume.labels, volume.data);
        updateMultiDataset(charts.activeResolved, activeResolved.labels, [activeResolved.activeData, activeResolved.resolvedData]);
        updateDataset(charts.classroom, topClassrooms.labels, topClassrooms.data);
        updateDataset(charts.resolution, resolution.labels, resolution.data);
        updateDataset(charts.timeOfDay, timeOfDay.labels, timeOfDay.data);
        updateMultiDataset(charts.sectionRisk, sectionRisk.labels, [sectionRisk.incidentData]);
    }
}

/* ==========================================================================
   HOME DASHBOARD CHARTS
   A small preview pair (Incidents by Classroom + Status Overview) shown on
   the Home/Dashboard view, in the same style as the reference screenshot.
   The Dashboard is visible on page load (unlike Analytics), so these are
   built immediately rather than waiting for a "view activated" event.
========================================================================== */
function isDashboardViewVisible() {
    const view = document.getElementById("dashboard-view");
    return !!view && !view.classList.contains("hidden");
}

function buildOrUpdateHomeCharts() {
    if (typeof Chart === "undefined") return;

    // Dashboard is no longer the view visible on page load (Command Center
    // is). Chart.js sizes a new chart to its canvas's current pixel
    // dimensions, so building it for the first time while the canvas is
    // display:none would leave it permanently 0x0 — same issue already
    // solved for Analytics via isAnalyticsViewVisible(). Once built, later
    // updates are just data swaps and are safe to run while hidden.
    if (!homeChartsBuilt && !isDashboardViewVisible()) return;

    const validIncidents = getValidIncidents();
    const palette = getPalette();

    const classroom = buildTopClassroomsSeries(validIncidents);
    const status = buildStatusSeries(validIncidents);

    toggleEmptyNote("chart-home-classroom-empty", !classroom.data.length);
    toggleEmptyNote("chart-home-status-empty", validIncidents.length === 0);

    Chart.defaults.animation = false;
    Chart.defaults.font.family = palette.fontFamily;
    Chart.defaults.color = palette.textSecondary;

    if (!homeChartsBuilt) {
        ["chart-home-classroom", "chart-home-status"].forEach(id => {
            const canvas = document.getElementById(id);
            const existing = canvas && Chart.getChart(canvas);
            if (existing) existing.destroy();
        });

        const classroomCanvas = document.getElementById("chart-home-classroom");
        if (classroomCanvas) {
            charts.homeClassroom = new Chart(classroomCanvas, {
                type: "bar",
                data: {
                    labels: classroom.labels,
                    datasets: [{ label: "Incidents", data: classroom.data, backgroundColor: palette.pink, maxBarThickness: 28, borderRadius: 4 }]
                },
                options: hBarOptions(palette)
            });
        }

        const statusCanvas = document.getElementById("chart-home-status");
        if (statusCanvas) {
            charts.homeStatus = new Chart(statusCanvas, {
                type: "doughnut",
                plugins:[{
                    id:"reportTotal",
                    afterDraw({ctx,chartArea:area,data}) {
                        if(!area) return;
                        const [active,resolved]=data.datasets[0].data;
                        statusCanvas.setAttribute("aria-label",active+" active, "+resolved+" resolved");
                        ctx.save();
                        ctx.textAlign="center";
                        ctx.textBaseline="middle";
                        ctx.fillStyle=palette.textPrimary;
                        ctx.font="600 22px Poppins, sans-serif";
                        const x=(area.left+area.right)/2,y=(area.top+area.bottom)/2;
                        ctx.fillText(String(active+resolved),x,y-7);
                        ctx.font="400 11px Poppins, sans-serif";
                        ctx.fillStyle=palette.textSecondary;
                        ctx.fillText("Reports",x,y+12);
                        ctx.restore();
                    }
                }],
                data: {
                    labels: status.labels,
                    datasets: [{
                        data: status.data,
                        backgroundColor: [palette.emergency, palette.safe],
                        borderColor: palette.border,
                        borderWidth: 2
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    cutout: "76%",
                    plugins: {
                        legend: { position: "bottom", onClick:()=>{}, labels: {
                            boxWidth: 9, padding: 16, font: { size: 12 },
                            generateLabels:chart=>chart.data.labels.map((label,i)=>({
                                text:label+"  "+chart.data.datasets[0].data[i],
                                fillStyle:chart.data.datasets[0].backgroundColor[i],lineWidth:0,index:i
                            }))
                        } }
                    }
                }
            });
        }

        homeChartsBuilt = true;
    } else {
        updateDataset(charts.homeClassroom, classroom.labels, classroom.data);
        updateDataset(charts.homeStatus, status.labels, status.data);
    }
}

function updateDataset(chart, labels, data) {
    if (!chart) return;
    chart.data.labels = labels;
    chart.data.datasets[0].data = data;
    chart.update("none");
}

// Same as updateDataset, but for charts with more than one dataset (e.g.
// Active vs. Resolved) — dataArrays[i] replaces chart.data.datasets[i].data.
function updateMultiDataset(chart, labels, dataArrays) {
    if (!chart) return;
    chart.data.labels = labels;
    dataArrays.forEach((data, i) => {
        if (chart.data.datasets[i]) chart.data.datasets[i].data = data;
    });
    chart.update("none");
}

/* ==========================================================================
   COMMAND CENTER — HERO CHARTS
   "Incident Activity" (Active vs Resolved, grouped rounded bars) and
   "Incident Status" (doughnut) live on the Command Center view, which is
   the view visible by default on page load (unlike Dashboard/Analytics).
   That means the very first build already has correct canvas dimensions,
   so no visibility gating is needed before the first paint — the guard
   below only protects against the (rare) case of a snapshot arriving
   while the user has already navigated to another view.
========================================================================== */
function isCommandCenterViewVisible() {
    const view = document.getElementById("command-center-view");
    return !!view && !view.classList.contains("hidden");
}

// The trend chart also advances by calendar month, independently of Analytics.
function buildActivitySeries(validIncidents, period, offset) {
    const key=iso(monthStart(currentMonth(),-offset)).slice(0,7);
    const range=calendarMonth(key);
    const buckets=buildAnalyticsPeriodBuckets(period,range);
    const counts=new Map(buckets.keys.map(k=>[k,0]));
    for(const row of validIncidents) {
        const day=asDay(row.timestamp);
        if (day<range.from || day>range.to) continue;
        const bucket=buckets.bucketKeyForTimestamp(Number(row.timestamp));
        counts.set(bucket,counts.get(bucket)+1);
    }
    return {labels:buckets.labels, data:[...counts.values()],rangeLabel:monthName(key)};
}

// Use labeled bars so a zero count has no filled area.
function renderStatusBars(status) {
    const legend = document.getElementById("cc-status-rings-legend");
    if (!legend) return;
    const [activeCount, resolvedCount] = status.data;
    const total = activeCount + resolvedCount;

    const activePct = total > 0 ? Math.round((activeCount / total) * 100) : 0;
    const resolvedPct = total > 0 ? Math.round((resolvedCount / total) * 100) : 0;

    legend.innerHTML = `
        <div class="cc-bubble-legend-row">
            <span class="cc-bubble-legend-dot dot-active"></span>
            <span class="cc-bubble-legend-label">Active</span>
            <span class="cc-bubble-legend-bar-track"><span class="cc-bubble-legend-bar-fill fill-active" style="width:${activePct}%"></span></span>
            <span class="cc-bubble-legend-value">${activeCount}</span>
        </div>
        <div class="cc-bubble-legend-row">
            <span class="cc-bubble-legend-dot dot-resolved"></span>
            <span class="cc-bubble-legend-label">Resolved</span>
            <span class="cc-bubble-legend-bar-track"><span class="cc-bubble-legend-bar-fill fill-resolved" style="width:${resolvedPct}%"></span></span>
            <span class="cc-bubble-legend-value">${resolvedCount}</span>
        </div>
    `;
}

function renderFacilityActivity(validIncidents) {
    const container = document.getElementById("cc-facility-activity-list");
    if (!container) return;

    const classroom = buildTopClassroomsSeries(validIncidents);
    const top = classroom.labels.map((label, i) => ({ label, count: classroom.data[i] })).slice(0, 5);

    if (top.length === 0) {
        container.innerHTML = `<p class="analytics-empty-note">No incident data available.</p>`;
        return;
    }

    const maxCount = Math.max(...top.map(f => f.count));
    container.innerHTML = top.map(facility => {
        const pct = maxCount > 0 ? Math.round((facility.count / maxCount) * 100) : 0;
        return `
            <div class="cc-facility-row">
                <div class="cc-facility-row-top">
                    <span class="cc-facility-name"></span>
                    <span class="cc-facility-count">${facility.count}</span>
                </div>
                <div class="cc-facility-bar-track"><div class="cc-facility-bar-fill" style="width:${pct}%"></div></div>
            </div>
        `;
    }).join("");
    container.querySelectorAll(".cc-facility-name").forEach((el,i)=>el.textContent=top[i].label);
}

function buildOrUpdateCommandCenterCharts() {
    const validIncidents = getValidIncidents();
    const palette = getPalette();

    // Facility Activity and the Incident Status rings are plain DOM/SVG,
    // not Chart.js — safe to update regardless of Chart.js load state or
    // canvas visibility.
    renderFacilityActivity(validIncidents);
    const status = buildStatusSeries(validIncidents);
    renderStatusBars(status);
    const ringsWrap = document.getElementById("cc-status-rings-wrap");
    if (ringsWrap) ringsWrap.classList.toggle("hidden", validIncidents.length === 0);
    toggleEmptyNote("cc-status-empty", validIncidents.length === 0);

    if (typeof Chart === "undefined") return;
    if (!ccChartsBuilt && !isCommandCenterViewVisible()) return;

    const activity = buildActivitySeries(validIncidents, ccActivityPeriod, ccActivityOffset);
    const trendData = activity.data;

    toggleEmptyNote("chart-cc-activity-empty", !trendData.some(Boolean));
    updateCcTrendRangeLabel(activity.rangeLabel);

    Chart.defaults.animation = false;
    Chart.defaults.font.family = palette.fontFamily;
    Chart.defaults.color = palette.textSecondary;

    if (!ccChartsBuilt) {
        const activityCanvas = document.getElementById("chart-cc-activity");
        if (activityCanvas) {
            const existing = Chart.getChart(activityCanvas);
            if (existing) existing.destroy();

            charts.ccActivity = new Chart(activityCanvas, {
                type: "bar",
                data: {labels:activity.labels,datasets:[{
                    label:"Reports",data:trendData,backgroundColor:"#419a75",
                    hoverBackgroundColor:palette.safe,borderRadius:4,maxBarThickness:30
                }]},
                options: trendAreaOptions(palette)
            });
        }

        ccChartsBuilt = true;
    } else {
        charts.ccActivity.data.labels = activity.labels;
        charts.ccActivity.data.datasets[0].data = trendData;
        charts.ccActivity.update("none");
    }
}

/* ==========================================================================
   INCIDENT TREND — large area-chart options
   Single-series total-incident trend (the Command Center centerpiece).
   Kept separate from baseActivityBarOptions since this chart needs a
   custom tooltip (no raw timestamps, "AUG 15 / 5 INCIDENTS" styling) and
   no legend (it's one series).
========================================================================== */
function trendAreaOptions(palette) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                backgroundColor: "#12392f",
                titleColor: "#bdebd5",
                bodyColor: "#ffffff",
                titleFont: { size: 11, weight: "700" },
                bodyFont: { size: 12, weight: "700" },
                padding: 10,
                cornerRadius: 8,
                displayColors: false,
                callbacks: {
                    title: (items) => items.length ? items[0].label.toUpperCase() : "",
                    label: (item) => `${item.parsed.y} INCIDENT${item.parsed.y === 1 ? "" : "S"}`
                }
            }
        },
        scales: {
            x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, font: { size: 11 } } },
            y: { beginAtZero: true, ticks: { precision: 0, maxTicksLimit: 5, font: { size: 11 } }, grid: { color: palette.border } }
        }
    };
}

/* ==========================================================================
   INCIDENT VOLUME — area-chart options
   Styled after a clean "simple area chart" reference: no gridlines, no
   visible axis border, just quiet tick labels. Kept separate from the
   Command Center's trendAreaOptions (same tooltip idea, different look)
   since the two charts serve different visual roles.
========================================================================== */
function volumeAreaOptions(palette) {
    return {

        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                backgroundColor: "#12392f",
                titleColor: "#bdebd5",
                bodyColor: "#ffffff",
                titleFont: { size: 11, weight: "700" },
                bodyFont: { size: 12, weight: "700" },
                padding: 10,
                cornerRadius: 8,
                displayColors: false,
                callbacks: {
                    title: (items) => items.length ? items[0].label.toUpperCase() : "",
                    label: (item) => `${item.parsed.y} INCIDENT${item.parsed.y === 1 ? "" : "S"}`
                }
            }
        },
        scales: {
            x: {
                grid: { display: false },
                border: { display: false },
                ticks: { font: { size: 10 }, color: palette.textSecondary }
            },
            y: {
                beginAtZero: true,
                grid: { display: false },
                border: { display: false },
                ticks: { precision: 0, font: { size: 10 }, color: palette.textSecondary }
            }
        }
    };
}

function setupCcActivityPeriodControl() {
    const select = document.getElementById("cc-activity-period-select");
    if (select) {
        select.value = ccActivityPeriod;
        select.addEventListener("change", () => {
            ccActivityPeriod = select.value;
            buildOrUpdateCommandCenterCharts();
        });
    }

    for(const id of ["cc-activity-period-select"]) {
        const monthly=byId(id)?.querySelector('[value="monthly"]');
        if(monthly) monthly.remove(); // a single calendar month never needs a trailing month series
    }
    setupCcTrendScrollControls();
}

/* ==========================================================================
   INCIDENT TREND — SCROLL TO PREVIOUS DATES
   The trend chart only ever showed a fixed trailing window (last 7 days /
   6 weeks / 6 months). These controls page that window backward/forward
   by one period at a time so earlier activity is reachable, and the
   currently-shown range is labeled above the chart.
========================================================================== */
function setupCcTrendScrollControls() {
    const prevBtn = document.getElementById("cc-trend-prev");
    const nextBtn = document.getElementById("cc-trend-next");
    if (!prevBtn || !nextBtn) return;

    prevBtn.addEventListener("click", () => {
        if (ccActivityOffset >= (Number(currentMonth().slice(0,4))-2000)*12 + Number(currentMonth().slice(5))-1) return;
        ccActivityOffset += 1;
        nextBtn.disabled = ccActivityOffset <= 0;
        buildOrUpdateCommandCenterCharts();
    });

    nextBtn.addEventListener("click", () => {
        if (ccActivityOffset <= 0) return;
        ccActivityOffset -= 1;
        nextBtn.disabled = ccActivityOffset <= 0;
        buildOrUpdateCommandCenterCharts();
    });
}

function updateCcTrendRangeLabel(rangeLabel) {
    const label = document.getElementById("cc-trend-range-label");
    const nextBtn = document.getElementById("cc-trend-next");
    if (label) label.textContent = rangeLabel;
    if (nextBtn) nextBtn.disabled = ccActivityOffset <= 0;
}

/* ==========================================================================
   ACTIVE VS RESOLVED — two-line options
   The legend lives in the surrounding HTML (matching the dot colors used
   everywhere else in the app for these two statuses), so the in-chart
   legend stays off. The tooltip uses "index" mode so hovering any point
   along the x-axis shows both series at once, each labeled by dataset name
   so they're never ambiguous.
========================================================================== */
function activeResolvedLineOptions(palette) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                backgroundColor: "#231f28",
                titleColor: "#ffffff",
                bodyColor: "#ffffff",
                titleFont: { size: 11, weight: "700" },
                bodyFont: { size: 11, weight: "600" },
                padding: 10,
                cornerRadius: 8,
                callbacks: {
                    title: (items) => items.length ? items[0].label.toUpperCase() : "",
                    label: (item) => `${item.dataset.label}: ${item.parsed.y}`
                }
            }
        },
        scales: {
            x: { grid: { display: false }, ticks: { maxTicksLimit: 7, maxRotation: 0, font: { size: 11 } } },
            y: { beginAtZero: true, ticks: { precision: 0, maxTicksLimit: 5, font: { size: 11 } }, grid: { color: palette.border } }
        }
    };
}

/* ==========================================================================
   TOP CLASSROOMS — horizontal bar options
========================================================================== */
function hBarOptions(palette) {
    return {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
            x: { beginAtZero: true, ticks: { precision: 0, maxTicksLimit: 5, font: { size: 11 } }, grid: { color: palette.border } },
            y: { grid: { display: false }, ticks: { font: { size: 10 } } }
        }
    };
}

function sectionRiskBarOptions(palette) {
    return {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
            legend: { display: false },
            tooltip: {
                backgroundColor: "#231f28",
                titleColor: "#ffffff",
                bodyColor: "#ffffff",
                titleFont: { size: 11, weight: "700" },
                bodyFont: { size: 11, weight: "600" },
                padding: 10,
                cornerRadius: 8,
                callbacks: {
                    label: (item) => `${item.dataset.label}: ${item.parsed.x}`
                }
            }
        },
        scales: {
            x: { beginAtZero: true, ticks: { precision: 0, maxTicksLimit: 5, font: { size: 11 } }, grid: { color: palette.border } },
            y: { grid: { display: false }, ticks: { font: { size: 10 } } }
        }
    };
}

/* ==========================================================================
   VISIBILITY GUARD
   Chart.js sizes a new chart to its canvas's current pixel dimensions. If a
   chart is first created while the Analytics tab is hidden (display:none),
   the canvas is 0x0 and the chart stays invisible forever, even after the
   tab is opened. So: never build charts for the first time while hidden —
   only update KPI text (cheap, no layout needed) until the tab is actually
   visible.
========================================================================== */
function isAnalyticsViewVisible() {
    const view = document.getElementById("analytics-view");
    return !!view && !view.classList.contains("hidden");
}

function refreshAnalytics() {
    if (!chartsBuilt && !isAnalyticsViewVisible()) {
        renderKpis(computeKpis(analyticsRows()));
        return;
    }
    buildOrUpdateCharts();
}

const filterCSS = `#analytics-view .rp-switch{flex-wrap:wrap} #analytics-view .rp-switch button{flex:auto} #analytics-view .rp-source{flex-wrap:wrap}
#rp-paper-panel{grid-column:1/-1;min-width:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
#rp-paper-panel[hidden],#analytics-view.rp-paper-mode>:is(.analytics-kpi-row,.analytics-chart-card,.analytics-chart-grid,#rp-charts,#rp-list,#ai-widget-fab,#ai-widget-panel){display:none!important}
#rp-paper-panel .rp-fig{min-width:0;background:#ffffff;color:#132f26;border-radius:10px;border:1px solid #dce7df;padding:18px}
#rp-paper-panel .rp-wide{grid-column:1/-1}
#rp-paper-panel h3{font-size:16px;margin:0;line-height:1.4;font-weight:650;letter-spacing:-.15px}
#rp-paper-panel small{font-size:11px;letter-spacing:.09em;color:#116343;text-transform:uppercase;font-weight:650;display:block;margin-bottom:6px}
#rp-paper-panel p{margin:7px 0 0;line-height:1.55;color:#526960;font-size:13px}
#rp-paper-panel .rp-scope{padding:12px 16px;background:#e3f3e9;border-left:3px solid #116343;margin:0}
#rp-paper-panel .rp-bars{display:grid;gap:11px;margin-top:17px}
#rp-paper-panel .rp-row{display:grid;grid-template-columns:100px minmax(20px,1fr) 32px;gap:9px;align-items:center;font-size:12px}
#rp-paper-panel .rp-row b{text-align:right;font-variant-numeric:tabular-nums}
#rp-paper-panel .rp-row em{display:block;height:9px;border-radius:3px;background:#eff5f0}
#rp-paper-panel .rp-row i{display:block;height:100%;border-radius:3px;background:#268461}
#rp-paper-panel .rp-line{overflow:auto}
#rp-paper-panel svg{display:block;width:100%;min-width:610px;margin-top:12px}
#rp-paper-panel .rp-row span {white-space:nowrap}
@media(max-width:700px){#rp-paper-panel{grid-template-columns:minmax(0,1fr)}#rp-paper-panel .rp-fig{padding:13px}}
#rp-source-label{font-size:12px;color:var(--text-secondary);margin:5px 0 0;overflow-wrap:anywhere}
#analytics-view.rp-file #rp-source-label{color:#116343}
#rp-tools,#rp-charts,#rp-list{grid-column:1/-1;min-width:0;font-size:13px;color:var(--text-primary)}
#analytics-view .rp-source,#rp-tools .rp-range,#rp-tabs,#rp-charts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
#analytics-view :where(.rp-source,#rp-tools,#rp-charts) :is(button,select,input){
 font:inherit;font-size:13px;font-weight:550;line-height:1.3;min-height:37px;border:1px solid #dce7df;
 background:#fff;color:#153b2d;padding:8px 12px;border-radius:7px;cursor:pointer;color-scheme:light;min-width:0
}
#analytics-view :where(.rp-source,#rp-tools,#rp-charts) button:hover{background:#d5efdf}
#analytics-view :where(.rp-source,#rp-tools,#rp-charts) button:disabled{color:#817787;cursor:default}
#analytics-view .rp-switch{display:inline-flex;align-items:center;border:1px solid #dce7df;background:var(--bg-panel);border-radius:8px;padding:2px;gap:1px}
#analytics-view .rp-switch :is(button,select){background:transparent;border:0;min-height:32px;border-radius:5px;padding:6px 11px}
#analytics-view select option{background:#ffffff}
#analytics-view .rp-switch button[aria-pressed=true]{background:#116343;color:#ffffff}
#analytics-view #rp-month{width:145px;text-align:center}
#analytics-view #rp-save{background:#116343;color:#fff;border-color:#116343;font-weight:650}
#analytics-view #rp-save:disabled{background:#4c4049;color:#cec4cb}
#analytics-view #rp-guide{color:#116343;background:transparent;border-color:transparent}
#analytics-view #rp-guide{margin-left:auto}
#rp-caption{font-size:12px;color:var(--text-secondary);margin-left:auto}
#rp-message:not(:empty),#rp-notes{padding:12px;margin-top:10px;border-radius:8px;background:#fff;color:#153b2d;font-size:13px;line-height:1.6}
#rp-notes{flex:1 1 100%;margin:0;padding:15px}
#rp-explain{white-space:pre-line;line-height:1.9;color:#536960;margin-top:5px}
#analytics-view #rp-tabs{gap:4px}
#analytics-view #rp-tabs button{border:0;border-radius:5px;background:none;color:#365346}
#analytics-view #rp-tabs button[aria-pressed=true]{background:#116343;color:#ffffff}
#analytics-view #rp-tabs button:hover{background:#dcece0}
#rp-tools.rp-drag{outline:2px dashed #116343;outline-offset:8px}
#analytics-view .analytics-chart-card-volume,#analytics-view.rp-file>.analytics-chart-card-status,#analytics-view.one-chart>.analytics-chart-card{grid-column:1/-1}
#analytics-view.one-chart .analytics-chart-grid {grid-template-columns:1fr}
#analytics-view.one-chart .analytics-chart-grid:not(:has(.analytics-chart-card:not(.rp-muted))){display:none}
#analytics-view.one-chart .analytics-chart-card .analytics-chart-canvas-wrap {height:clamp(220px,37vh,420px);min-height:210px}
#analytics-view #rp-list{background:var(--bg-panel);border:1px solid var(--border-color);border-radius:8px;order:5}
#rp-list summary{padding:14px;cursor:pointer}
#rp-list .rp-scroll{overflow:auto;max-height:320px}
#rp-list table{border-spacing:0;width:100%;white-space:nowrap;font-size:13px}
#rp-list :is(th,td){text-align:left;border-top:1px solid var(--border-color);padding:11px 14px}
#rp-list th{position:sticky;top:0;background:#eaf5ed}
#admin-account-meta,#analytics-view [hidden],#analytics-view .rp-muted {display:none!important}
#analytics-view .analytics-intro{flex-wrap:wrap;gap:10px}
#analytics-view #rp-pick-chart{display:none}
#analytics-view .rp-switch button[aria-pressed=true]{background:#116343;color:#fff}
#rp-list summary{color:var(--text-primary)}
.study-count{color:var(--text-secondary);font-size:12px}
#cc-status-rings-legend .cc-bubble-legend-bar-fill{display:block}
@media(max-width:800px){
 #analytics-view #rp-pick-chart{display:block;flex:1;min-height:41px}
 #analytics-view #rp-tabs{display:none}
 #analytics-view #rp-charts{gap:6px}
 #analytics-view .rp-source,#analytics-view .rp-switch{width:100%}
 #analytics-view .rp-source button{flex:auto}
 #analytics-view .rp-range{display:grid;grid-template-columns:minmax(0,1fr) auto}
 #rp-caption{grid-column:1/-1;margin:0}
 #analytics-view .analytics-chart-header-actions{flex-wrap:wrap}
 #analytics-view .analytics-kpi-row{grid-template-columns:repeat(2,minmax(0,1fr))}
 #analytics-view .analytics-kpi-card{min-width:0;padding:12px}
 #analytics-view .analytics-kpi-value{font-size:1.3rem;overflow-wrap:anywhere}
}
@media(max-width:370px){
 #analytics-view .rp-range {display:flex}
}
#analytics-view #rp-tools #rp-month{width:112px;padding-inline:4px}
#rp-summary {font-size:13px;color:var(--text-secondary);margin:10px 0 0;line-height:1.55}
#rp-summary:focus{outline:0}
#analytics-view .analytics-chart-card-volume .analytics-chart-header{gap:8px}
@media(max-width:800px) {
 #analytics-view #rp-tools .rp-range {display:grid;grid-template-columns:1fr 1fr;gap:7px}
 #analytics-view #rp-tools #rp-caption{font-size:11px}
 #analytics-view .analytics-kpi-row .analytics-kpi-card{min-height:85px}
 #analytics-view .analytics-intro{align-items:flex-start}
}
#analytics-view #rp-tools .rp-range{display:flex;align-items:center;gap:10px}
#analytics-view #rp-tools #rp-month{width:185px;min-height:42px;padding-inline:12px;font-size:14px}
@media(max-width:600px){#analytics-view #rp-tools #rp-month{flex:1} #rp-caption{display:none}}
`;
const manuscript = {
  "2026-07": {
    "method": "Deterministic sawtooth",
    "daily": {
      "figure": "2.2",
      "labels": [
        "2026-07-01",
        "2026-07-02",
        "2026-07-03",
        "2026-07-04",
        "2026-07-05",
        "2026-07-06",
        "2026-07-07",
        "2026-07-08",
        "2026-07-09",
        "2026-07-10",
        "2026-07-11",
        "2026-07-12",
        "2026-07-13",
        "2026-07-14",
        "2026-07-15",
        "2026-07-16",
        "2026-07-17",
        "2026-07-18",
        "2026-07-19",
        "2026-07-20",
        "2026-07-21",
        "2026-07-22",
        "2026-07-23",
        "2026-07-24",
        "2026-07-25",
        "2026-07-26",
        "2026-07-27",
        "2026-07-28",
        "2026-07-29",
        "2026-07-30",
        "2026-07-31"
      ],
      "counts": [
        1,
        2,
        3,
        4,
        5,
        1,
        2,
        3,
        4,
        5,
        1,
        2,
        3,
        4,
        5,
        1,
        2,
        3,
        4,
        5,
        1,
        2,
        3,
        4,
        5,
        1,
        2,
        3,
        4,
        5,
        1
      ],
      "total": 91,
      "source": "word/charts/chart2.xml"
    },
    "classrooms": {
      "figure": "3.2",
      "labels": [
        "8-F",
        "10-D",
        "10-C",
        "10-B",
        "9-E"
      ],
      "counts": [
        4,
        4,
        4,
        4,
        4
      ],
      "total": 20,
      "source": "word/charts/chart4.xml"
    },
    "resolution": {
      "figure": "4.2",
      "labels": [
        "< 5 min",
        "5–10 min",
        "10–20 min",
        "20–30 min",
        "30–60 min",
        "> 60 min"
      ],
      "counts": [
        0,
        0,
        14,
        21,
        65,
        80
      ],
      "total": 180,
      "source": "word/charts/chart6.xml"
    },
    "timeOfDay": {
      "figure": "5.2",
      "labels": [
        "Morning",
        "Afternoon",
        "Evening",
        "Night"
      ],
      "counts": [
        0,
        181,
        0,
        0
      ],
      "total": 181,
      "source": "word/charts/chart8.xml"
    },
    "formula": "1 + ((day - 1) % 5)",
    "note": "The daily series totals 91. The resolution and time-of-day series total 180 and 181. These are independent manuscript values."
  },
  "2026-08": {
    "method": "Randomized simulation",
    "daily": {
      "figure": "2.1",
      "labels": [
        "2026-08-01",
        "2026-08-02",
        "2026-08-03",
        "2026-08-04",
        "2026-08-05",
        "2026-08-06",
        "2026-08-07",
        "2026-08-08",
        "2026-08-09",
        "2026-08-10",
        "2026-08-11",
        "2026-08-12",
        "2026-08-13",
        "2026-08-14",
        "2026-08-15",
        "2026-08-16",
        "2026-08-17",
        "2026-08-18",
        "2026-08-19",
        "2026-08-20",
        "2026-08-21",
        "2026-08-22",
        "2026-08-23",
        "2026-08-24",
        "2026-08-25",
        "2026-08-26",
        "2026-08-27",
        "2026-08-28",
        "2026-08-29",
        "2026-08-30",
        "2026-08-31"
      ],
      "counts": [
        2,
        1,
        3,
        7,
        0,
        3,
        3,
        1,
        2,
        4,
        1,
        3,
        2,
        0,
        2,
        2,
        2,
        1,
        4,
        5,
        5,
        3,
        5,
        4,
        4,
        3,
        4,
        1,
        4,
        2,
        5
      ],
      "total": 88,
      "source": "word/charts/chart1.xml"
    },
    "classrooms": {
      "figure": "3.1",
      "labels": [
        "7-A",
        "8-A",
        "12-SAPPHIRE",
        "10-A",
        "9-A"
      ],
      "counts": [
        38,
        33,
        31,
        28,
        28
      ],
      "total": 158,
      "source": "word/charts/chart3.xml"
    },
    "resolution": {
      "figure": "4.1",
      "labels": [
        "< 5 min",
        "5–10 min",
        "10–20 min",
        "20–30 min",
        "30–60 min",
        "> 60 min"
      ],
      "counts": [
        0,
        12,
        13,
        16,
        46,
        98
      ],
      "total": 185,
      "source": "Discussion, Figure 4.1. The embedded chart instead contains classroom counts."
    },
    "timeOfDay": {
      "figure": "5.1",
      "labels": [
        "Morning",
        "Afternoon",
        "Evening",
        "Night"
      ],
      "counts": [
        87,
        98,
        0,
        0
      ],
      "total": 185,
      "source": "word/charts/chart7.xml"
    },
    "alternateClassrooms": {
      "figure": "4.1",
      "labels": [
        "11-EBONY",
        "9-A",
        "9-B",
        "7-B",
        "9-D"
      ],
      "counts": [
        5,
        6,
        6,
        6,
        10
      ],
      "total": 33,
      "source": "word/charts/chart5.xml"
    },
    "note": "The daily series totals 88. The top five in Figure 3.1 sum to 158. Figure 4.1 displays a different classroom series. The resolution discussion and time-of-day chart each total 185. August 28 and 30 have 1 and 2 reports in the workbook."
  }
};
// Keep published aggregates separate from per-incident analytics. The paper's
// figures cover different totals, so never turn a figure into incident rows.
function renderReference(panel, key) {
    const entry=manuscript[key];
    if(!entry){ panel.replaceChildren();return; }
    const july=key==="2026-07";
    const name=july?"July 2026":"August 2026";
    const daily=entry.daily;
    const x=i=>23+i*27.7, y=n=>200-n*22;
    const ticks=daily.counts.map((n,i)=>`<text x="${x(i)}" y="222" fill="#536960">${i+1}</text>
        <circle cx="${x(i)}" cy="${y(n)}" r="3.6" fill="#17724f"><title>${daily.labels[i]} · ${n} reports</title></circle>
        <text x="${x(i)}" y="${y(n)-10}" fill="#132f26" font-weight="650">${n}</text>`).join("");
    const points=daily.counts.map((n,i)=>x(i)+","+y(n)).join(" ");
    const bars=(series,title,note="")=>`<article class="rp-fig">
       <small>Figure ${series.figure} · ${name}</small><h3>${title}</h3>
       <div class="rp-bars">${series.counts.map((n,i)=>`<div class="rp-row"><span>${series.labels[i]}</span><em><i style="width:${100*n/Math.max(...series.counts)}%"></i></em><b>${n}</b></div>`).join("")}</div>
       <p>${note || "Series total · "+series.total}</p></article>`;
    const caption=july?"The count increases from 1 to 5 and starts over every five days. July 31 starts the seventh cycle.":
        "August 4 peaks at 7 reports. August 5 and 14 have no reports. August 28 and 30 have 1 and 2 respectively.";
    // All strings below come from embedded, verified constants, never file HTML.
    panel.innerHTML=`<article class="rp-fig rp-wide">
       <small>Figure ${daily.figure} · ${name} · ${daily.total} simulated reports</small>
       <h3>${entry.method}</h3><p>${caption}</p>
       <div class="rp-line" tabindex="0"><svg viewBox="0 0 880 243" role="img" aria-label="Daily report counts from day 1 to 31. ${daily.counts.join(", ")}" text-anchor="middle" font-size="13">
       ${[0,2,4,6].map(n=>`<path d="M18 ${y(n)} H863" stroke="#dce7df"/>`).join("")}
       <polyline points="${points}" fill="none" stroke="#369770" stroke-width="2.6" stroke-linejoin="round"/>${ticks}
       <text x="440" y="242" font-size="12" fill="#536960">Day of month</text></svg></div>
       </article>
       <p class="rp-wide rp-scope">${entry.note}</p>
       ${bars(entry.classrooms,"Top classrooms","Five displayed classrooms · "+entry.classrooms.total+" reports")}
       ${bars(entry.timeOfDay,"Time of day")}
       ${bars(entry.resolution,"Resolution time",july?"Series total · 180":"Discussion values · 185 reports. The embedded chart shows classrooms.")}
       ${july?"":bars(entry.alternateClassrooms,"Classrooms in the embedded chart","The discussion of Figure 3.1 also lists these counts.")}`;
}

const STUDY_DATA = {
 "TRND_20260701_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #091",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1782890820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0091",
  "studentName": "Test Student",
  "timestamp": 1782886320000
 },
 "TRND_20260702_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #093",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1782973440000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0093",
  "studentName": "Test Student",
  "timestamp": 1782970200000
 },
 "TRND_20260702_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #092",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1782973740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0092",
  "studentName": "Test Student",
  "timestamp": 1782972660000
 },
 "TRND_20260703_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #094",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783058880000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0094",
  "studentName": "Test Student",
  "timestamp": 1783055460000
 },
 "TRND_20260703_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #095",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783060920000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0095",
  "studentName": "Test Student",
  "timestamp": 1783057620000
 },
 "TRND_20260703_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #096",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783062120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0096",
  "studentName": "Test Student",
  "timestamp": 1783060020000
 },
 "TRND_20260704_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #099",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783142760000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0099",
  "studentName": "Test Student",
  "timestamp": 1783137780000
 },
 "TRND_20260704_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #098",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783143120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0098",
  "studentName": "Test Student",
  "timestamp": 1783139940000
 },
 "TRND_20260704_10A_04": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #100",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783143600000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0100",
  "studentName": "Test Student",
  "timestamp": 1783141260000
 },
 "TRND_20260704_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #097",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783147620000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0097",
  "studentName": "Test Student",
  "timestamp": 1783145220000
 },
 "TRND_20260705_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #102",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783226460000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0102",
  "studentName": "Test Student",
  "timestamp": 1783225320000
 },
 "TRND_20260705_9AOFFICE_05": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #105",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783233000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0105",
  "studentName": "Test Student",
  "timestamp": 1783230720000
 },
 "TRND_20260705_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #101",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783233300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0101",
  "studentName": "Test Student",
  "timestamp": 1783231620000
 },
 "TRND_20260705_7A_03": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #103",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783236660000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0103",
  "studentName": "Test Student",
  "timestamp": 1783232100000
 },
 "TRND_20260705_8A_04": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #104",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783235100000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0104",
  "studentName": "Test Student",
  "timestamp": 1783232820000
 },
 "TRND_20260706_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #106",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783324020000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0106",
  "studentName": "Test Student",
  "timestamp": 1783317840000
 },
 "TRND_20260707_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #107",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783403640000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0107",
  "studentName": "Test Student",
  "timestamp": 1783399440000
 },
 "TRND_20260707_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #108",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783406580000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0108",
  "studentName": "Test Student",
  "timestamp": 1783404480000
 },
 "TRND_20260708_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #110",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783493040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0110",
  "studentName": "Test Student",
  "timestamp": 1783490760000
 },
 "TRND_20260708_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #111",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783497120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0111",
  "studentName": "Test Student",
  "timestamp": 1783491960000
 },
 "TRND_20260708_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #109",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783497720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0109",
  "studentName": "Test Student",
  "timestamp": 1783493280000
 },
 "TRND_20260709_7A_04": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #115",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783576380000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0115",
  "studentName": "Test Student",
  "timestamp": 1783570800000
 },
 "TRND_20260709_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #112",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783572060000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0112",
  "studentName": "Test Student",
  "timestamp": 1783570980000
 },
 "TRND_20260709_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #113",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783576260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0113",
  "studentName": "Test Student",
  "timestamp": 1783574100000
 },
 "TRND_20260709_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #114",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783580580000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0114",
  "studentName": "Test Student",
  "timestamp": 1783575660000
 },
 "TRND_20260710_10A_03": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #118",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783660380000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0118",
  "studentName": "Test Student",
  "timestamp": 1783656480000
 },
 "TRND_20260710_11AMARANTH_04": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #119",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783662780000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0119",
  "studentName": "Test Student",
  "timestamp": 1783657740000
 },
 "TRND_20260710_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #117",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783663260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0117",
  "studentName": "Test Student",
  "timestamp": 1783659840000
 },
 "TRND_20260710_12SAPPHIRE_05": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #120",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783668720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0120",
  "studentName": "Test Student",
  "timestamp": 1783664280000
 },
 "TRND_20260710_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #116",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783665660000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0116",
  "studentName": "Test Student",
  "timestamp": 1783664640000
 },
 "TRND_20260711_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #121",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783752420000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0121",
  "studentName": "Test Student",
  "timestamp": 1783751040000
 },
 "TRND_20260712_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #122",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783836960000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0122",
  "studentName": "Test Student",
  "timestamp": 1783835040000
 },
 "TRND_20260712_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #123",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783841580000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0123",
  "studentName": "Test Student",
  "timestamp": 1783838100000
 },
 "TRND_20260713_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #126",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783924260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0126",
  "studentName": "Test Student",
  "timestamp": 1783918320000
 },
 "TRND_20260713_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #124",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783927200000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0124",
  "studentName": "Test Student",
  "timestamp": 1783924740000
 },
 "TRND_20260713_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #125",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1783927620000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0125",
  "studentName": "Test Student",
  "timestamp": 1783925160000
 },
 "TRND_20260714_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #127",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784009100000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0127",
  "studentName": "Test Student",
  "timestamp": 1784005740000
 },
 "TRND_20260714_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #129",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784011620000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0129",
  "studentName": "Test Student",
  "timestamp": 1784005980000
 },
 "TRND_20260714_10A_04": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #130",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784009280000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0130",
  "studentName": "Test Student",
  "timestamp": 1784007420000
 },
 "TRND_20260714_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #128",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784014920000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0128",
  "studentName": "Test Student",
  "timestamp": 1784011680000
 },
 "TRND_20260715_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #132",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784089680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0132",
  "studentName": "Test Student",
  "timestamp": 1784088240000
 },
 "TRND_20260715_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #131",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784093700000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0131",
  "studentName": "Test Student",
  "timestamp": 1784089680000
 },
 "TRND_20260715_7A_03": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #133",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784095320000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0133",
  "studentName": "Test Student",
  "timestamp": 1784092440000
 },
 "TRND_20260715_9AOFFICE_05": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #135",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784096640000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0135",
  "studentName": "Test Student",
  "timestamp": 1784093220000
 },
 "TRND_20260715_8A_04": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #134",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784102820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0134",
  "studentName": "Test Student",
  "timestamp": 1784098260000
 },
 "TRND_20260716_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #136",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784182680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0136",
  "studentName": "Test Student",
  "timestamp": 1784181480000
 },
 "TRND_20260717_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #137",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784269500000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0137",
  "studentName": "Test Student",
  "timestamp": 1784265660000
 },
 "TRND_20260717_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #138",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784273280000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0138",
  "studentName": "Test Student",
  "timestamp": 1784269380000
 },
 "TRND_20260718_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #141",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784353980000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0141",
  "studentName": "Test Student",
  "timestamp": 1784348400000
 },
 "TRND_20260718_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #140",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784356440000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0140",
  "studentName": "Test Student",
  "timestamp": 1784353200000
 },
 "TRND_20260718_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #139",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784355780000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0139",
  "studentName": "Test Student",
  "timestamp": 1784353500000
 },
 "TRND_20260719_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #144",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784444040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0144",
  "studentName": "Test Student",
  "timestamp": 1784440860000
 },
 "TRND_20260719_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #142",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784443380000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0142",
  "studentName": "Test Student",
  "timestamp": 1784441640000
 },
 "TRND_20260719_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #143",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784448120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0143",
  "studentName": "Test Student",
  "timestamp": 1784441940000
 },
 "TRND_20260719_7A_04": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #145",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784450280000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0145",
  "studentName": "Test Student",
  "timestamp": 1784444220000
 },
 "TRND_20260720_10A_03": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #148",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784523900000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0148",
  "studentName": "Test Student",
  "timestamp": 1784522460000
 },
 "TRND_20260720_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #147",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784530020000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0147",
  "studentName": "Test Student",
  "timestamp": 1784525580000
 },
 "TRND_20260720_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #146",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784531400000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0146",
  "studentName": "Test Student",
  "timestamp": 1784525820000
 },
 "TRND_20260720_11AMARANTH_04": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #149",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784528040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0149",
  "studentName": "Test Student",
  "timestamp": 1784526540000
 },
 "TRND_20260720_12SAPPHIRE_05": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #150",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784535300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0150",
  "studentName": "Test Student",
  "timestamp": 1784529120000
 },
 "TRND_20260721_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #151",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784617920000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0151",
  "studentName": "Test Student",
  "timestamp": 1784613720000
 },
 "TRND_20260722_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #152",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784702460000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0152",
  "studentName": "Test Student",
  "timestamp": 1784696640000
 },
 "TRND_20260722_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #153",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784704980000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0153",
  "studentName": "Test Student",
  "timestamp": 1784700540000
 },
 "TRND_20260723_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #155",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784789400000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0155",
  "studentName": "Test Student",
  "timestamp": 1784786340000
 },
 "TRND_20260723_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #156",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784790720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0156",
  "studentName": "Test Student",
  "timestamp": 1784787720000
 },
 "TRND_20260723_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #154",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784793120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0154",
  "studentName": "Test Student",
  "timestamp": 1784788680000
 },
 "TRND_20260724_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #158",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784869740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0158",
  "studentName": "Test Student",
  "timestamp": 1784867640000
 },
 "TRND_20260724_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #157",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784874120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0157",
  "studentName": "Test Student",
  "timestamp": 1784870880000
 },
 "TRND_20260724_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #159",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784879400000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0159",
  "studentName": "Test Student",
  "timestamp": 1784873160000
 },
 "TRND_20260724_10A_04": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #160",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784874540000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0160",
  "studentName": "Test Student",
  "timestamp": 1784873640000
 },
 "TRND_20260725_8A_04": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #164",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784959680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0164",
  "studentName": "Test Student",
  "timestamp": 1784953500000
 },
 "TRND_20260725_9AOFFICE_05": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #165",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784956560000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0165",
  "studentName": "Test Student",
  "timestamp": 1784955660000
 },
 "TRND_20260725_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #162",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784962260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0162",
  "studentName": "Test Student",
  "timestamp": 1784957280000
 },
 "TRND_20260725_7A_03": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #163",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784961060000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0163",
  "studentName": "Test Student",
  "timestamp": 1784959860000
 },
 "TRND_20260725_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #161",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1784966160000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0161",
  "studentName": "Test Student",
  "timestamp": 1784960220000
 },
 "TRND_20260726_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #166",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785049860000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0166",
  "studentName": "Test Student",
  "timestamp": 1785048540000
 },
 "TRND_20260727_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #168",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785131820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0168",
  "studentName": "Test Student",
  "timestamp": 1785130860000
 },
 "TRND_20260727_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #167",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785136560000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0167",
  "studentName": "Test Student",
  "timestamp": 1785133020000
 },
 "TRND_20260728_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #169",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785218880000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0169",
  "studentName": "Test Student",
  "timestamp": 1785216720000
 },
 "TRND_20260728_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #170",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785223980000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0170",
  "studentName": "Test Student",
  "timestamp": 1785221160000
 },
 "TRND_20260728_9AOFFICE_03": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #171",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785227880000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0171",
  "studentName": "Test Student",
  "timestamp": 1785221940000
 },
 "TRND_20260729_7A_04": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #175",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785300300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0175",
  "studentName": "Test Student",
  "timestamp": 1785298080000
 },
 "TRND_20260729_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #172",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785301680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0172",
  "studentName": "Test Student",
  "timestamp": 1785298800000
 },
 "TRND_20260729_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #173",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785304200000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0173",
  "studentName": "Test Student",
  "timestamp": 1785300300000
 },
 "TRND_20260729_12SAPPHIRE_03": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #174",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785307200000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0174",
  "studentName": "Test Student",
  "timestamp": 1785303780000
 },
 "TRND_20260730_12SAPPHIRE_05": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "TREND #180",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785389040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0180",
  "studentName": "Test Student",
  "timestamp": 1785386340000
 },
 "TRND_20260730_10A_03": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "TREND #178",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785393060000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0178",
  "studentName": "Test Student",
  "timestamp": 1785389100000
 },
 "TRND_20260730_11AMARANTH_04": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "TREND #179",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785393300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0179",
  "studentName": "Test Student",
  "timestamp": 1785390540000
 },
 "TRND_20260730_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "TREND #176",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785394320000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0176",
  "studentName": "Test Student",
  "timestamp": 1785390540000
 },
 "TRND_20260730_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "TREND #177",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785397080000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0177",
  "studentName": "Test Student",
  "timestamp": 1785394320000
 },
 "TRND_20260731_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "TREND #181",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-trend-data",
  "resolvedAt": 1785482580000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "TREND-STU-0181",
  "studentName": "Test Student",
  "timestamp": 1785477360000
 },
 "RAND_20260801_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #032",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785549000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0032",
  "studentName": "Test Student",
  "timestamp": 1785542400000
 },
 "RAND_20260801_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #064",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785566760000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0064",
  "studentName": "Test Student",
  "timestamp": 1785566400000
 },
 "RAND_20260802_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #133",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785658440000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0133",
  "studentName": "Test Student",
  "timestamp": 1785653400000
 },
 "RAND_20260803_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #038",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785719700000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0038",
  "studentName": "Test Student",
  "timestamp": 1785713940000
 },
 "RAND_20260803_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #003",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785724740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0003",
  "studentName": "Test Student",
  "timestamp": 1785720420000
 },
 "RAND_20260803_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #029",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785735000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0029",
  "studentName": "Test Student",
  "timestamp": 1785731340000
 },
 "RAND_20260804_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #172",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785801120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0172",
  "studentName": "Test Student",
  "timestamp": 1785800340000
 },
 "RAND_20260804_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #018",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785804000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0018",
  "studentName": "Test Student",
  "timestamp": 1785801480000
 },
 "RAND_20260804_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #024",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785805440000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0024",
  "studentName": "Test Student",
  "timestamp": 1785803940000
 },
 "RAND_20260804_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #145",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785811020000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0145",
  "studentName": "Test Student",
  "timestamp": 1785807900000
 },
 "RAND_20260804_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #039",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785821640000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0039",
  "studentName": "Test Student",
  "timestamp": 1785815820000
 },
 "RAND_20260804_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #103",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785826560000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0103",
  "studentName": "Test Student",
  "timestamp": 1785819660000
 },
 "RAND_20260804_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #067",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785828600000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0067",
  "studentName": "Test Student",
  "timestamp": 1785823380000
 },
 "RAND_20260806_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #006",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785979140000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0006",
  "studentName": "Test Student",
  "timestamp": 1785973020000
 },
 "RAND_20260806_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #079",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785990720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0079",
  "studentName": "Test Student",
  "timestamp": 1785985200000
 },
 "RAND_20260806_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #087",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1785989820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0087",
  "studentName": "Test Student",
  "timestamp": 1785985860000
 },
 "RAND_20260807_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #002",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786071660000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0002",
  "studentName": "Test Student",
  "timestamp": 1786067460000
 },
 "RAND_20260807_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #179",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786073340000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0179",
  "studentName": "Test Student",
  "timestamp": 1786072380000
 },
 "RAND_20260807_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #146",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786077900000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0146",
  "studentName": "Test Student",
  "timestamp": 1786075500000
 },
 "RAND_20260808_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #104",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786157040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0104",
  "studentName": "Test Student",
  "timestamp": 1786151160000
 },
 "RAND_20260809_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #069",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786246140000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0069",
  "studentName": "Test Student",
  "timestamp": 1786243200000
 },
 "RAND_20260809_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #085",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786266060000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0085",
  "studentName": "Test Student",
  "timestamp": 1786261500000
 },
 "RAND_20260810_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #125",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786331940000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0125",
  "studentName": "Test Student",
  "timestamp": 1786325580000
 },
 "RAND_20260810_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #078",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786332300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0078",
  "studentName": "Test Student",
  "timestamp": 1786328280000
 },
 "RAND_20260810_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #013",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786333380000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0013",
  "studentName": "Test Student",
  "timestamp": 1786328400000
 },
 "RAND_20260810_8A_02": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #174",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786343400000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0174",
  "studentName": "Test Student",
  "timestamp": 1786337580000
 },
 "RAND_20260811_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #102",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786425900000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0102",
  "studentName": "Test Student",
  "timestamp": 1786425180000
 },
 "RAND_20260812_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #030",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786498680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0030",
  "studentName": "Test Student",
  "timestamp": 1786492740000
 },
 "RAND_20260812_10A_02": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #150",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786519740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0150",
  "studentName": "Test Student",
  "timestamp": 1786513500000
 },
 "RAND_20260812_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #054",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786515540000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0054",
  "studentName": "Test Student",
  "timestamp": 1786514160000
 },
 "RAND_20260813_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #022",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786594740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0022",
  "studentName": "Test Student",
  "timestamp": 1786591320000
 },
 "RAND_20260813_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #077",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786597080000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0077",
  "studentName": "Test Student",
  "timestamp": 1786594680000
 },
 "RAND_20260815_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #100",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786769520000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0100",
  "studentName": "Test Student",
  "timestamp": 1786762800000
 },
 "RAND_20260815_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #155",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786771260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0155",
  "studentName": "Test Student",
  "timestamp": 1786765800000
 },
 "RAND_20260816_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #033",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786847940000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0033",
  "studentName": "Test Student",
  "timestamp": 1786841700000
 },
 "RAND_20260816_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #053",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786858020000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0053",
  "studentName": "Test Student",
  "timestamp": 1786851840000
 },
 "RAND_20260817_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #151",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786937100000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0151",
  "studentName": "Test Student",
  "timestamp": 1786931820000
 },
 "RAND_20260817_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #056",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1786937340000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0056",
  "studentName": "Test Student",
  "timestamp": 1786934520000
 },
 "RAND_20260818_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #081",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787021040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0081",
  "studentName": "Test Student",
  "timestamp": 1787014980000
 },
 "RAND_20260819_7A_02": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #028",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787102520000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0028",
  "studentName": "Test Student",
  "timestamp": 1787098020000
 },
 "RAND_20260819_7A_04": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #094",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787100540000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0094",
  "studentName": "Test Student",
  "timestamp": 1787098260000
 },
 "RAND_20260819_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #015",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787108100000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0015",
  "studentName": "Test Student",
  "timestamp": 1787101800000
 },
 "RAND_20260819_7A_03": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #044",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787111880000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0044",
  "studentName": "Test Student",
  "timestamp": 1787104920000
 },
 "RAND_20260820_7A_02": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #153",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787195640000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0153",
  "studentName": "Test Student",
  "timestamp": 1787191740000
 },
 "RAND_20260820_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #114",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787203680000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0114",
  "studentName": "Test Student",
  "timestamp": 1787200920000
 },
 "RAND_20260820_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #107",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787208360000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0107",
  "studentName": "Test Student",
  "timestamp": 1787203800000
 },
 "RAND_20260820_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #126",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787209740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0126",
  "studentName": "Test Student",
  "timestamp": 1787203980000
 },
 "RAND_20260820_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #123",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787216340000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0123",
  "studentName": "Test Student",
  "timestamp": 1787212260000
 },
 "RAND_20260821_12SAPPHIRE_02": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #171",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787281500000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0171",
  "studentName": "Test Student",
  "timestamp": 1787280360000
 },
 "RAND_20260821_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #066",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787290740000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0066",
  "studentName": "Test Student",
  "timestamp": 1787288460000
 },
 "RAND_20260821_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #075",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787295420000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0075",
  "studentName": "Test Student",
  "timestamp": 1787292300000
 },
 "RAND_20260821_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #062",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787299920000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0062",
  "studentName": "Test Student",
  "timestamp": 1787293860000
 },
 "RAND_20260821_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #135",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787298360000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0135",
  "studentName": "Test Student",
  "timestamp": 1787297220000
 },
 "RAND_20260822_7A_02": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #076",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787372820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0076",
  "studentName": "Test Student",
  "timestamp": 1787366520000
 },
 "RAND_20260822_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #105",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787373120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0105",
  "studentName": "Test Student",
  "timestamp": 1787372460000
 },
 "RAND_20260822_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #020",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787388120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0020",
  "studentName": "Test Student",
  "timestamp": 1787385180000
 },
 "RAND_20260823_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #005",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787465880000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0005",
  "studentName": "Test Student",
  "timestamp": 1787461380000
 },
 "RAND_20260823_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #026",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787469180000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0026",
  "studentName": "Test Student",
  "timestamp": 1787463960000
 },
 "RAND_20260823_11AMARANTH_02": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #086",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787470860000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0086",
  "studentName": "Test Student",
  "timestamp": 1787465400000
 },
 "RAND_20260823_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #049",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787472240000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0049",
  "studentName": "Test Student",
  "timestamp": 1787465520000
 },
 "RAND_20260823_11AMARANTH_03": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #170",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787472300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0170",
  "studentName": "Test Student",
  "timestamp": 1787470140000
 },
 "RAND_20260824_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #156",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787534820000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0156",
  "studentName": "Test Student",
  "timestamp": 1787533800000
 },
 "RAND_20260824_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #082",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787553960000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0082",
  "studentName": "Test Student",
  "timestamp": 1787547540000
 },
 "RAND_20260824_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #040",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787551080000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0040",
  "studentName": "Test Student",
  "timestamp": 1787549040000
 },
 "RAND_20260824_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #072",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787554140000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0072",
  "studentName": "Test Student",
  "timestamp": 1787552280000
 },
 "RAND_20260825_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #043",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787629260000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0043",
  "studentName": "Test Student",
  "timestamp": 1787624280000
 },
 "RAND_20260825_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #091",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787628780000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0091",
  "studentName": "Test Student",
  "timestamp": 1787625780000
 },
 "RAND_20260825_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #134",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787635860000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0134",
  "studentName": "Test Student",
  "timestamp": 1787633700000
 },
 "RAND_20260825_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #058",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787641800000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0058",
  "studentName": "Test Student",
  "timestamp": 1787635500000
 },
 "RAND_20260826_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #120",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787719320000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0120",
  "studentName": "Test Student",
  "timestamp": 1787712480000
 },
 "RAND_20260826_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #113",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787727960000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0113",
  "studentName": "Test Student",
  "timestamp": 1787724240000
 },
 "RAND_20260826_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #178",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787726940000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0178",
  "studentName": "Test Student",
  "timestamp": 1787725380000
 },
 "RAND_20260827_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #164",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787801040000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0164",
  "studentName": "Test Student",
  "timestamp": 1787797560000
 },
 "RAND_20260827_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #180",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787803140000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0180",
  "studentName": "Test Student",
  "timestamp": 1787797800000
 },
 "RAND_20260827_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #169",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787805000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0169",
  "studentName": "Test Student",
  "timestamp": 1787801520000
 },
 "RAND_20260827_7A_01": {
  "classroom": "7-A",
  "facilityId": "left-7a",
  "grade": 7,
  "incidentNumber": "RAND #175",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787812080000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0175",
  "studentName": "Test Student",
  "timestamp": 1787805780000
 },
 "RAND_20260828_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #036",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787886420000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0036",
  "studentName": "Test Student",
  "timestamp": 1787885580000
 },
 "RAND_20260829_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #042",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787974320000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0042",
  "studentName": "Test Student",
  "timestamp": 1787967720000
 },
 "RAND_20260829_9AOFFICE_02": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #073",
  "incidentType": "Fire/Smoke",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787984340000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0073",
  "studentName": "Test Student",
  "timestamp": 1787981100000
 },
 "RAND_20260829_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #080",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787991660000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0080",
  "studentName": "Test Student",
  "timestamp": 1787985900000
 },
 "RAND_20260829_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #090",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1787992320000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0090",
  "studentName": "Test Student",
  "timestamp": 1787988660000
 },
 "RAND_20260830_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #035",
  "incidentType": "Security",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788049620000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0035",
  "studentName": "Test Student",
  "timestamp": 1788049140000
 },
 "RAND_20260830_9AOFFICE_01": {
  "classroom": "9-A OFFICE",
  "facilityId": "bottom-9a",
  "grade": 9,
  "incidentNumber": "RAND #010",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788069420000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0010",
  "studentName": "Test Student",
  "timestamp": 1788065280000
 },
 "RAND_20260831_12SAPPHIRE_01": {
  "classroom": "12-SAPPHIRE",
  "facilityId": "shs1-sapphire",
  "grade": 12,
  "incidentNumber": "RAND #173",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788141300000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0173",
  "studentName": "Test Student",
  "timestamp": 1788136920000
 },
 "RAND_20260831_8A_01": {
  "classroom": "8-A",
  "facilityId": "right-8a",
  "grade": 8,
  "incidentNumber": "RAND #070",
  "incidentType": "Accident",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788144720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0070",
  "studentName": "Test Student",
  "timestamp": 1788142260000
 },
 "RAND_20260831_11AMARANTH_01": {
  "classroom": "11-AMARANTH",
  "facilityId": "shs1-amaranth",
  "grade": 11,
  "incidentNumber": "RAND #106",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788150120000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0106",
  "studentName": "Test Student",
  "timestamp": 1788148500000
 },
 "RAND_20260831_10A_02": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #121",
  "incidentType": "Other",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788159000000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0121",
  "studentName": "Test Student",
  "timestamp": 1788156540000
 },
 "RAND_20260831_10A_01": {
  "classroom": "10-A",
  "facilityId": "bottom-10a",
  "grade": 10,
  "incidentNumber": "RAND #117",
  "incidentType": "Medical",
  "isTestData": true,
  "locationOverridden": false,
  "reportedVia": "seed-script-random-data",
  "resolvedAt": 1788165720000,
  "roomWide": false,
  "status": "Resolved",
  "studentId": "RAND-STU-0117",
  "studentName": "Test Student",
  "timestamp": 1788163020000
 }
};
// No automatic database writes. Only explicitly approved, resolved test history
// is publishable. Never import personal identifiers, notes or arbitrary HTML.
const bundled = readPreview(JSON.stringify({incidents:STUDY_DATA}),"July & August 2026");
const paperSource={...bundled,paper:true};
let publishing = false;
function safeReport(row) {
    if (!row.isTestData || row.status !== "Resolved" ||
        !Number.isSafeInteger(row.resolvedAt) || row.resolvedAt < row.timestamp ||
        row.resolvedAt > Date.now() || row.timestamp > Date.now() ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(row.key) ||
        !/^[A-Za-z0-9 #_-]{1,52}$/.test(row.incidentNumber || "") ||
        !/^[A-Za-z0-9 .()_/-]{1,54}$/.test(row.incidentType || "")) return null;
    const room = SCHOOL_FACILITIES.find(f => f.name === row.classroom && (!row.facilityId || row.facilityId === f.id));
    if (!room) return null;
    const result = {incidentNumber: "TEST · "+row.incidentNumber.replace(/^TEST · /,""),
        classroom:room.name,facilityId:room.id,timestamp:row.timestamp,
        incidentType:row.incidentType, status:"Resolved", resolvedAt:row.resolvedAt,
        roomWide:false, isTestData:true, reportedVia:"analytics-study", studentName:"Test Student"};
    if (Number.isInteger(row.grade) && row.grade>=7 && row.grade<=12) result.grade=row.grade;
    return result;
}
function shareable(source) {
    return !source?.paper && source?.simulated && source.rows.length<=1000 && source.rows.every(r => safeReport(r));
}
function historySignature(r) {
    return JSON.stringify([r.timestamp,r.classroom,r.incidentType,r.resolvedAt,r.status,r.isTestData]);
}
function updateBadges() {
    const tests = incidents.filter(r=>r.isTestData===true).length;
    for (const id of ["command-center-view","dashboard-view","incident-log-view"]) {
        const view = byId(id);
        if(!view) continue;
        let note=view.querySelector(".study-count");
        if (!note) {
            note=document.createElement("div");note.className="study-count";view.prepend(note);
        }
        note.hidden=!tests;
        note.textContent="History includes "+tests+" simulated reports";
    }
}
async function publishStudy() {
    const source = filePreview, msg = byId("rp-message");
    if (publishing || !shareable(source)) return;
    const auth = getAuth(firebaseApp), user=auth.currentUser;
    if (!user || !navigator.onLine) {msg.textContent="Connect to the internet and sign in as an administrator to save.";return;}
    publishing=true;
    const lock = [...document.querySelectorAll("#rp-open,#rp-return,#rp-study,#rp-paper,#rp-save,#rp-file")];
    lock.forEach(b=>b.disabled=true);
    let added=0, skipped=0, conflicts=0, failed=0;
    try {
        msg.textContent="Checking administrator access…";
        if (!(await get(ref(database,"admins/"+user.uid))).exists() || auth.currentUser?.uid !== user.uid)
            throw Error("Administrator access required.");
        const data = (await get(incidentsRootRef)).val() || {};
        const seen = new Set(Object.values(data).map(historySignature));
        const work=[];
        for (const row of source.rows) {
            const record=safeReport(row), signature=historySignature(record);
            if (seen.has(signature)) {skipped++;continue;}
            if (Object.hasOwn(data,row.key)) {conflicts++;continue;}
            seen.add(signature);
            work.push({key:row.key,record});
        }
        if (!work.length) {
            msg.textContent=skipped+" already saved · "+conflicts+" conflicting IDs skipped. No changes made.";
            return;
        }
        if (!confirm("Save "+work.length+" simulated reports to the shared incident history?\n\nThis includes the entire dataset, regardless of the current date filter. All admins will see them in the incident log and totals. They will be marked TEST and Resolved. No existing record will be replaced.\n\n"+skipped+" duplicates and "+conflicts+" conflicting IDs will be skipped.")) {
            msg.textContent="Save cancelled. Your preview is unchanged.";return;
        }
        for (let i=0; i<work.length; i+=10) {
            if (auth.currentUser?.uid!==user.uid || failed || !navigator.onLine) break;
            msg.textContent="Saving history · "+i+" of "+work.length;
            await Promise.all(work.slice(i,i+10).map(async ({key,record})=>{
                try {
                    // A concurrent insert at the same key aborts instead of overwriting it.
                    const result=await runTransaction(ref(database,"incidents/"+key),
                        existing=>existing===null ? record : undefined,{applyLocally:false});
                    if (result.committed) added++;
                    else if (result.snapshot.val() && historySignature(result.snapshot.val())===historySignature(record)) skipped++;
                    else conflicts++;
                } catch { failed++; }
            }));
        }
        const remaining=source.rows.length-added-skipped-conflicts;
        if (!remaining && !conflicts) {
            const prior=selectedRange;
            changeSource(null);
            if(prior) setRange(prior);
        }
        msg.textContent=added+" saved · "+skipped+" already present · "+conflicts+" conflicting IDs skipped."+
            (remaining ? " "+remaining+" unsaved. Check access and connection, then retry." : "");
    } catch {msg.textContent="Could not verify administrator access or read Firebase. Check your connection and permissions.";}
    finally {publishing=false;lock.forEach(b=>b.disabled=false);}
}
function applyGreeting() {
    const user = getAuth(firebaseApp).currentUser;
    const given = user?.displayName?.trim().split(/\s+/)[0] || "";
    const first = /^[\p{L}’'-]{1,18}$/u.test(given) && given.toLowerCase()!==user?.email?.split("@")[0]?.toLowerCase() ? given : "Admin";
    document.documentElement.dataset.adminName=first;
    if(byId("sidebar-account-email")) byId("sidebar-account-email").textContent="Administrator";
    if(byId("admin-account-meta")) byId("admin-account-meta").textContent="Administrator";
    const el=byId("greeting-text");
    if (el) el.textContent=el.textContent.split(",")[0]+", "+first;
}
const chartNames = [
    ["volume","Daily reports","Daily report counts for the selected month."],
    ["active-resolved","Status","The current status of reports grouped by when they were filed."],
    ["classroom","Classrooms","The five classrooms with the most reports. Offices and other facilities are excluded."],
    ["resolution","Resolution","How long resolved reports took to close, grouped by elapsed time."],
    ["timeofday","Time of day","When reports came in, using Philippine time."],
    ["section-risk","Sections","The eight sections with the highest incident count."],
];
let focusChart="volume";
function selectChart(key) {
    const pick=byId("rp-pick-chart");
    const view=byId("analytics-view");
    const returningFocus=document.activeElement===pick;
    const sections=pick.querySelector('[value="section-risk"]');
    sections.hidden=sections.disabled=!!filePreview;
    if (filePreview && key==="section-risk") key="volume";
    focusChart=pick.value=key;
    byId("rp-charts").querySelector(".ai-ask-chart-btn").hidden=key!=="volume";
    byId("rp-breakdown").hidden=key!=="volume" || !!filePreview?.paper;
    view.classList.add("one-chart");
    for(const [id,,guide] of chartNames) {
        const card=byId("chart-"+id).closest(".analytics-chart-card");
        card.classList.toggle("rp-muted",key!==id);
        if(key!==id) continue;
        const title=card.querySelector("h3");
        if(pick.parentElement!==title.parentElement) title.before(pick);
        title.hidden=true;
        byId("rp-explain").textContent=guide;
    }
    if(returningFocus) pick.focus({preventScroll:true});
    requestAnimationFrame(()=>{
        const canvas=byId("chart-"+key);
        if(canvas.offsetWidth && window.Chart) Chart.getChart(canvas)?.resize();
    });
}
function monthlyText(rows,heading,tests) {
    if(!rows.length) return "No reports for "+heading+" in this dataset.";
    const k=computeKpis(rows);
    const days=new Map();
    for(const r of rows) {
        const day=asDay(r.timestamp);
        days.set(day,(days.get(day)||0)+1);
    }
    const peak=Math.max(...days.values());
    const busy=[...days].filter(([,n])=>n===peak);
    const count=k.total+(tests===k.total?" simulated":"")+(k.total===1?" report":" reports");
    const overview=heading+" had "+count+", with "+k.resolved+" resolved and "+k.active+" active.";
    if (days.size===1) return overview;
    return overview+" "+(busy.length===1 ? phLabel(busy[0][0],{month:"short",day:"numeric"})+" was busiest with "+peak+" reports." :
        busy.length+" days shared the peak of "+peak+" reports per day.");
}
function describeSeries(rows) {
    const out=byId("rp-readout");
    if(!rows.length) {out.textContent="No reports in this period.";return;}
    const volume=buildVolumeSeries(rows,currentPeriod);
    const peak=Math.max(...volume.data);
    const ties=volume.data.filter(n=>n===peak).length;
    const label=volume.labels[volume.data.indexOf(peak)];
    const time=buildTimeOfDaySeries(rows);
    const hour=Math.max(...time.data);
    out.textContent=(volume.labels.length>1 ? "Peak on "+label+" with "+peak+" report"+(peak===1?"":"s")+(ties>1?" (tied across "+ties+" periods)":"")+". " : "")+
        time.labels[time.data.indexOf(hour)]+" accounted for "+hour+" of "+rows.length+" reports.";
}
// Show all twelve choices, including months with no records.
function drawCalendar(source) {
    const key=chartRange.from.slice(0,7);
    const picker=byId("rp-month");
    if (filePreview?.paper) {
        picker.dataset.years="paper";
        picker.replaceChildren(...Object.keys(manuscript).map(k=>new Option(monthName(k),k)));
        picker.value=key;
        return;
    }
    if (filePreview === bundled) {
        const months = [...new Set(source.map(r=>asDay(r.timestamp).slice(0,7)))].sort();
        if(months.includes(key)) {
            picker.dataset.years="simulation";
            picker.replaceChildren(...months.map(k=>new Option(monthName(k),k)));
            picker.value=key;
            return;
        }
    }
    const year=Number(currentMonth().slice(0,4));
    const years=new Set([year,year-1,+key.slice(0,4)]);
    for(const row of source) years.add(new Date(Number(row.timestamp)+PH).getUTCFullYear());
    const sorted=[...years].sort((a,b)=>b-a);
    if(picker.dataset.years!==sorted.join(",")){
        picker.replaceChildren();
        for(const y of sorted) {
            for(let m=1;m<=12;m++){
                const value=y+"-"+String(m).padStart(2,"0");
                picker.add(new Option(monthName(value),value));
            }
        }
        picker.dataset.years=sorted.join(",");
    }
    picker.value=key;
}

// Compact overview, driven by the same filtered rows as the detailed charts.
function renderBreakdown(container, rows, field) {
    const counts = new Map();
    for (const row of rows) {
        const name = String(row[field] || "Unspecified").trim() || "Unspecified";
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    const ranked = [...counts].sort(([a,x],[b,y]) => y-x || a.localeCompare(b));
    container.replaceChildren();
    if (!ranked.length) {
        container.textContent = "No reports this month.";
        return;
    }
    for (const [label,n] of ranked.slice(0,5)) {
        const line = document.createElement("div");
        const name = document.createElement("span");
        name.textContent = label;
        const bar = document.createElement("span");
        bar.className = "track";
        const fill = document.createElement("i");
        fill.style.width = (100*n/ranked[0][1])+"%";
        bar.append(fill);
        const count = document.createElement("b");
        count.textContent = n;
        line.append(name,bar,count);
        container.append(line);
    }
}

function renderMonthOverview(rows) {
    const paper = !!filePreview?.paper;
    const month = selectedRange.from.slice(0,7);
    byId("rp-prev").disabled = paper ? !manuscript[iso(monthStart(month,-1)).slice(0,7)] : month==="2000-01";
    byId("rp-next").disabled = paper ? !manuscript[iso(monthStart(month,1)).slice(0,7)] : month==="2099-12";
    if(filePreview===bundled) {
        byId("rp-prev").disabled=byId("rp-month").selectedIndex===0;
        byId("rp-next").disabled=byId("rp-month").selectedIndex===byId("rp-month").length-1;
    }
    byId("rp-export").hidden = paper;
    byId("rp-export").disabled = !rows.length;
    byId("rp-total").textContent = rows.length+(rows.length===1?" report":" reports");
    byId("rp-breakdown").hidden = paper || focusChart!=="volume";
    if (!paper) {
        renderBreakdown(byId("rp-types"),rows,"incidentType");
        renderBreakdown(byId("rp-places"),rows,"classroom");
    }
}

function exportDailyCounts() {
    if (!latestRows.length || filePreview?.paper) return;
    const counts = buildVolumeSeries(latestRows,"daily").data;
    const month = selectedRange.from.slice(0,7);
    const source = filePreview===bundled ? "simulation" : filePreview ? "import" : "live";
    const lines = counts.map((n,i) => month+"-"+String(i+1).padStart(2,"0")+","+n);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([["Date (Asia/Manila),Reports",...lines].join("\r\n")],{type:"text/csv;charset=utf-8"}));
    a.download = "RescuePriority-"+source+"-"+month+".csv";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
}

function prepareDailyBars(series) {
    const peak=Math.max(...series.data);
    byId("chart-volume").setAttribute("aria-label",series.labels.map((l,i)=>l+": "+series.data[i]).join(", "));
    return series.data.map(n=>n===peak ? "#116343" : "#66b394");
}

function drawDailyChart(series, palette) {
    const bars = byId("rp-chart-mode").value==="bar";
    const options = volumeAreaOptions(palette);
    options.scales.x.ticks = {
        ...options.scales.x.ticks, minRotation:0,maxRotation:0,
        autoSkip:false, font:{size:11}, padding:9,
        callback(value) {
            const day=value+1;
            return day===1 || day%5===0 ? String(day) : "";
        }
    };
    options.scales.y.grid = {color:"#e3eee7",drawTicks:false};
    Object.assign(options.scales.y.ticks,{padding:10,maxTicksLimit:5,font:{size:11}});
    const fills=prepareDailyBars(series);
    options.plugins.tooltip.callbacks.label=item=>item.parsed.y+(item.parsed.y===1?" report":" reports");

    options.plugins.tooltip.titleColor="#fff";
    options.plugins.tooltip.backgroundColor="#114934";
    charts.volume?.destroy();
    charts.volume = new Chart(byId("chart-volume"), {
        type: bars ? "bar" : "line",
        data: {labels:series.labels, datasets:[{
            label:"Reports",data:series.data,backgroundColor:bars?fills:"#47a77b18",
            borderColor:"#116343",borderWidth:bars?0:2,hoverBackgroundColor:"#0b5639",
            borderRadius:4,borderSkipped:"bottom", maxBarThickness:19,barPercentage:0.74,fill:!bars,
            pointRadius:0,pointHoverRadius:4,tension:0
        }]},options
    });
}


function createToolbar() {
    const el=byId("rp-tools");
    el.innerHTML=`
    <details id="rp-data">
      <summary>Data <span aria-hidden="true">⌄</span></summary>
      <div class="rp-source">
      <div class="rp-switch">
        <button type="button" id="rp-return">Live data</button>
        <button type="button" id="rp-study">Simulation · Jul &amp; Aug 2026</button>
        <button type="button" id="rp-paper">Paper figures</button>
      </div>
      <input type="file" id="rp-file" accept=".json,application/json" hidden>
      <button type="button" id="rp-open" title="Choose or drop a JSON file">Import JSON</button>
      <button type="button" id="rp-save" hidden>Save to website</button>
      <button id="rp-export" title="Export daily report counts">Export CSV</button>
      </div>
    </details>
    <div class="rp-range">
      <button id="rp-prev" aria-label="Previous month">‹</button>
      <select id="rp-month" aria-label="Month"></select>
      <button id="rp-next" aria-label="Next month">›</button>
      <span id="rp-caption"></span>
    </div>
    <p id="rp-summary" tabindex="-1" aria-live="polite"></p>
    <div id="rp-message" role="status"></div>`;
    const view=byId("analytics-view");
    const intro=view.querySelector(".analytics-intro");
    intro.querySelector("h2").textContent="Analytics";
    intro.querySelector("p").id="rp-source-label";
    byId("btn-analytics-refresh").hidden=true;
    const data=byId("rp-data");
    const actions=document.createElement("div");
    actions.className="rp-actions";
    actions.append(el.querySelector(".rp-range"),data);
    intro.append(actions);
    data.addEventListener("click",event=>{
        if(event.target.closest("button")) data.open=false;
    });
    document.addEventListener("click",event=>{if(!data.contains(event.target)) data.open=false;});
    document.addEventListener("keydown",event=>{
        if(event.key==="Escape" && data.open) {
            data.open=false;
            data.querySelector("summary").focus();
        }
    });
    const nav=document.createElement("div");
    nav.id="rp-charts";
    nav.innerHTML='<select id="rp-pick-chart" aria-label="Choose chart"></select><button type="button" id="rp-guide" aria-expanded="false">Chart guide</button><div id="rp-notes" hidden><strong id="rp-readout"></strong><div id="rp-explain"></div></div>';
    view.querySelector(".analytics-kpi-row").after(nav);
    for(const [id,label] of chartNames) byId("rp-pick-chart").add(new Option(label,id));
    byId("rp-pick-chart").onchange=e=>selectChart(e.target.value);
    for(const [id,panel] of [["rp-guide","rp-notes"]]) {
        byId(id).onclick=()=>{byId(panel).hidden=!byId(panel).hidden;byId(id).setAttribute("aria-expanded",String(!byId(panel).hidden));};
    }

    el.insertAdjacentHTML("afterend",'<div id="rp-paper-panel" hidden></div>');
    const volume=view.querySelector(".analytics-chart-card-volume");
    volume.insertAdjacentHTML("afterend",`<div id="rp-breakdown">
        <section><h3>Incident types <small>Top 5</small></h3><div id="rp-types"></div></section>
        <section><h3>Locations <small>Top 5</small></h3><div id="rp-places"></div></section>
    </div>`);
    volume.querySelector(".analytics-chart-header-actions").insertAdjacentHTML("afterbegin",
        '<select id="rp-chart-mode" aria-label="Daily report chart style"><option value="bar">Bars</option><option value="line">Line</option></select>');
    volume.querySelector("h3").insertAdjacentHTML("afterend",'<span id="rp-total"></span>');
    const insight=volume.querySelector(".ai-ask-chart-btn");
    insight.textContent="Daily insights";
    nav.prepend(insight);
    byId("rp-chart-mode").onchange=()=>drawDailyChart(buildVolumeSeries(latestRows,"daily"),getPalette());
    byId("rp-export").onclick=exportDailyCounts;
    for (const [id,step] of [["rp-prev",-1],["rp-next",1]]) {
        byId(id).onclick=()=>chooseMonth(iso(monthStart(selectedRange.from,step)).slice(0,7));
    }
    byId("rp-notes").prepend(byId("rp-summary"));
    byId("rp-charts").insertBefore(byId("ai-widget-fab"),byId("rp-notes"));
    const switchStudy=target=>{
        const month=selectedRange.from.slice(0,7);
        const previous=filePreview;
        changeSource(target);
        if(previous && manuscript[month]) chooseMonth(month);
    };
    byId("rp-study").onclick=()=>switchStudy(bundled);
    byId("rp-paper").onclick=()=>switchStudy(paperSource);
    byId("rp-save").onclick=publishStudy;
    byId("rp-study").title="Open 179 simulated reports";
}

function readPreview(raw, name) {
    const value = JSON.parse(raw.replace(/^\uFEFF/,""));
    if(value?.format==="RescuePriority.paper.v1"){
        // Reject altered copies instead of labelling other data as manuscript evidence.
        const same=(a,b)=>a===b || (a && b && typeof a==="object" && typeof b==="object" &&
            Array.isArray(a)===Array.isArray(b) && Object.keys(a).length===Object.keys(b).length &&
            Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k])));
        if(!same(value.months,manuscript)||!same(value.incidents,STUDY_DATA))
            throw Error("The file differs from the verified paper. Open Paper figures to see the original values.");
        return paperSource;
    }
    const records = value?.incidents ?? value;
    if (!records || typeof records !== "object") throw Error("Choose incident JSON.");
    const rows = Object.entries(records).map(([key,r])=>({...r,key}));
    if (!rows.length || rows.length>20000) throw Error("Choose a file with 1 to 20,000 incidents.");
    // Reject partial imports rather than silently changing the totals.
    if (!rows.every(r => r && Number.isSafeInteger(r.timestamp) &&
        r.timestamp >= Date.UTC(2000,0,1)-PH && r.timestamp < Date.UTC(2100,0,1)-PH &&
        ["Active","Resolved"].includes(r.status) && typeof r.classroom === "string" &&
        ["incidentType","incidentNumber"].every(k => r[k] == null || typeof r[k] === "string") &&
        (r.resolvedAt == null || Number.isSafeInteger(r.resolvedAt)))) {
        throw Error("Check each record for a classroom, status and millisecond timestamp (2000–2099).");
    }
    return {rows, name, simulated:rows.every(r => r.isTestData === true)};
}
function setRange(range) {
    if(!publishing) byId("rp-message").textContent = "";
    selectedRange = range;
    refreshAnalytics();
}
function chooseMonth(key) {
    if(!key) return;
    byId("rp-list").open=false;
    setRange(calendarMonth(key));
}
function changeSource(next) {
    fileRequest++;
    filePreview=next;
    currentPeriod="daily";
    const key=next ? next.rows.map(r=>asDay(r.timestamp).slice(0,7)).sort()[0] : currentMonth();
    chooseMonth(key);
}

async function openFiles(files) {
    if (publishing) return;
    const serial = ++fileRequest;
    let next;
    try {
        if (files.length !== 1 || !/\.json$/i.test(files[0].name)) throw Error("Choose one .json file.");
        if (files[0].size > 12*1024*1024) throw Error("The file exceeds 12 MB.");
        next = readPreview(await files[0].text(),files[0].name);
    } catch(e) {
        if (serial === fileRequest) byId("rp-message").textContent = "File not loaded. "+(e instanceof SyntaxError ? "Check the JSON format." : e.message);
        return;
    }
    if (serial === fileRequest) changeSource(next);
}

function renderTools(rows,source) {
    const view = byId("analytics-view");
    view.classList.toggle("rp-file", !!filePreview);
    const paper=!!filePreview?.paper;
    view.classList.toggle("rp-paper-mode",paper);
    byId("rp-paper").setAttribute("aria-pressed",String(paper));
    byId("rp-paper-panel").hidden=!paper;

    const tests=rows.filter(r=>r.isTestData===true).length;
    byId("rp-source-label").textContent=filePreview ?
        (filePreview===bundled ? "Simulation · Built-in dataset" : (filePreview.simulated ? "Simulation" : "Preview")+" · "+filePreview.name)+" · "+rows.length+" of "+filePreview.rows.length+" reports" :
        liveState+(tests?" · Includes "+tests+" simulated reports":"");
    byId("rp-return").setAttribute("aria-pressed",String(!filePreview));
    byId("rp-study").setAttribute("aria-pressed",String(filePreview===bundled));
    byId("rp-save").hidden=!shareable(filePreview);
    if (filePreview && byId("rp-save").hidden) byId("rp-source-label").textContent+=" · Preview only";
    const {from,to}=chartRange;
    drawCalendar(source);
    renderMonthOverview(rows);
    view.querySelector(".analytics-chart-card-volume h3").textContent="Daily reports";
    selectChart(focusChart);
    describeSeries(rows);
    const key=from.slice(0,7);
    const full=calendarMonth(key);
    const heading=from===full.from && to===full.to ? monthName(key) : fullDate(from)+(from===to?"":" – "+fullDate(to));
    byId("rp-summary").textContent=(!filePreview&&!hasLiveSnapshot) ? liveState :
        monthlyText(rows,heading,tests);
    byId("chart-volume-empty").textContent=(!filePreview&&!hasLiveSnapshot) ? liveState : "No reports in the selected period.";


    const dates = fullDate(from) + (from===to ? "" : " – "+fullDate(to));
    byId("rp-caption").textContent = dates+" · Philippine time"+(!rows.length ? " · No matching reports" : "");
    if(paper){
        byId("rp-source-label").textContent="Manuscript figures · Read only";
        byId("rp-summary").textContent="Each chart shows its published values. Choose July & August 2026 to recalculate from individual reports.";
        renderReference(byId("rp-paper-panel"),key);
    } else if (filePreview===bundled) {
        byId("rp-source-label").textContent="Simulated reports · Philippine time";
        if(manuscript[key]) byId("rp-summary").textContent=manuscript[key].method+" · "+byId("rp-summary").textContent;
    }
    const list = byId("rp-list");
    list.hidden = !filePreview;
    list.ontoggle = null;
    list.querySelector("summary").textContent = "Browse reports ("+rows.length+")";
    const table = list.querySelector("tbody");
    table.replaceChildren();
    if (!filePreview) { list.open = false; return; }
    const time = new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Manila",month:"short",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit"});
    function showRows(){
        if (!list.open || table.childElementCount) return;
        const frag = document.createDocumentFragment();
        for(const row of [...rows].sort((a,b)=>a.timestamp-b.timestamp)){
            const tr = document.createElement("tr");
            for(const v of [time.format(row.timestamp),row.incidentNumber,row.classroom,row.incidentType,row.status]){
                tr.insertCell().textContent = v ?? "—";
            }
            frag.append(tr);
        }
        table.append(frag);
        table.parentNode.parentNode.scrollTop=0;
    }
    list.ontoggle = showRows;
    showRows();
}

function setupAnalyticsTools() {
    const view = byId("analytics-view");
    const style = document.createElement("style");
    style.textContent = filterCSS;
    document.head.insertBefore(style,document.querySelector('link[href="mint.css"]'));
    const tools = document.createElement("div");
    tools.id="rp-tools";
    tools.className="rp-tools";
    view.querySelector(".analytics-intro").after(tools);
    createToolbar();
    view.querySelector(".analytics-chart-card-volume p").textContent = "Daily reports for this month";
    view.querySelector(".analytics-chart-card-status p").textContent = "Current status of reports filed during this period";
    view.querySelector(".analytics-chart-card-risk p").textContent = "Reports during this period";
    byId("chart-classroom-empty").textContent = "No classroom reports in this period.";
    byId("analytics-period-select")?.remove();
    byId("analytics-month-nav")?.remove();
    view.querySelector(".analytics-kpi-row").insertAdjacentHTML("afterend",`
      <details id="rp-list" class="rp-list" hidden><summary></summary>
      <div class="rp-scroll"><table><thead><tr><th>Reported (PHT)</th><th>Report</th><th>Location</th><th>Type</th><th>Status</th></tr></thead>
      <tbody></tbody></table></div></details>`);
    byId("rp-open").onclick = () => byId("rp-file").click();
    byId("rp-file").onchange = e => { openFiles([...e.target.files]); e.target.value=""; };
    byId("rp-return").onclick = () => changeSource(null);
    view.addEventListener("dragover", e => {
        if (!Array.from(e.dataTransfer.types).includes("Files")) return;
        e.preventDefault();
        tools.classList.add("rp-drag");
    });
    view.addEventListener("dragleave", e => {if (!view.contains(e.relatedTarget)) tools.classList.remove("rp-drag");});
    view.addEventListener("drop", e => {
        e.preventDefault();
        tools.classList.remove("rp-drag");
        openFiles([...e.dataTransfer.files]);
    });
    byId("rp-month").onchange = e => chooseMonth(e.target.value);
    refreshAnalytics();
}

function setupRefreshButton() {
    const button = document.getElementById("btn-analytics-refresh");
    if (button) {
        button.addEventListener("click", refreshAnalytics);
    }
}

document.addEventListener("DOMContentLoaded", () => {
    applyGreeting();
    window.addEventListener("rp:admin-identity",applyGreeting);
    setupAnalyticsTools();
    setupCcActivityPeriodControl();
    setupRefreshButton();
    setupIncidentsListener();
    setupSectionRiskRefreshTriggers();

    // Chart.js (loaded in index.html) tries three CDNs in sequence — that
    // can finish loading AFTER this module has already run once with Chart
    // undefined. If/when it does finish, build the charts at that point.
    window.addEventListener("rp:chartjs-loaded", () => {
        buildOrUpdateCharts();
        buildOrUpdateHomeCharts();
        buildOrUpdateCommandCenterCharts();
    });

    // Build charts (with correct canvas size) the first time the tab is opened,
    // and force a resize on every subsequent open — a hidden -> visible CSS
    // flip doesn't fire a window resize event, so Chart.js won't notice its
    // canvas now has real dimensions unless told explicitly.
    window.addEventListener("rp:analytics-view-activated", () => {
        refreshAnalytics();
        requestAnimationFrame(() => {
            Object.values(charts).forEach(chart => chart && chart.resize());
        });
    });

    window.addEventListener("rp:dashboard-view-activated", () => {
        buildOrUpdateHomeCharts();
        requestAnimationFrame(() => {
            if (charts.homeClassroom) charts.homeClassroom.resize();
            if (charts.homeStatus) charts.homeStatus.resize();
        });
    });

    // Command Center is already visible on first load, so the very first
    // buildOrUpdateCommandCenterCharts() call (fired from the incidents
    // listener above) already builds with correct canvas dimensions. This
    // listener only handles returning to the view after navigating away.
    window.addEventListener("rp:command-center-view-activated", () => {
        buildOrUpdateCommandCenterCharts();
        requestAnimationFrame(() => {
            if (charts.ccActivity) charts.ccActivity.resize();
        });
    });
});

// Aggregate locally so the chart assistant can describe the actual selection,
// including an offline preview, without sending raw reports or student details.
export function assistantSnapshot(scope="live", month="") {
    const chart=scope==="chart";
    const study=scope==="study";
    if (!study && !(chart && filePreview) && !hasLiveSnapshot) return null;
    const fromChart=chart && filePreview;
    let rows=study ? bundled.rows : chart ? latestRows : getValidIncidents().filter(r=>!r.isTestData);
    if (month) rows=rows.filter(r=>asDay(r.timestamp).startsWith(month));
    const simulated=rows.filter(r=>r.isTestData).length;
    const kpis=computeKpis(rows);
    const time=buildTimeOfDaySeries(rows);
    const rooms=buildTopClassroomsSeries(rows);
    const totals={};
    for(const r of rows){
        const day=asDay(r.timestamp);
        totals[day]=(totals[day]||0)+1;
    }
    const peak=Math.max(0,...Object.values(totals));
    const dates=Object.keys(totals).filter(k=>totals[k]===peak).sort();
    const scopeLabel=study?"Built-in simulation":fromChart?(filePreview.simulated?"Simulated preview":"File preview"):chart?"Shared history":"Live records excluding tests";
    const resolution=buildResolutionDistribution(rows);
    return {
        summary:month ? monthlyText(rows,monthName(month),simulated) : null,
        scope:scopeLabel+(month?" · "+monthName(month):chart?" · "+fullDate(chartRange.from)+" – "+fullDate(chartRange.to):""),
        incidentStatistics:kpis,simulated,
        peakCount:peak, peakDates:dates.slice(0,10),
        today:totals[asDay(Date.now())]||0,
        topClassrooms:rooms.labels.map((label,i)=>({label,count:rooms.data[i]})),
        timeOfDay:time.labels.map((label,i)=>({label,count:time.data[i]})),
        resolution:resolution.labels.map((label,i)=>({label,count:resolution.data[i]})),
        localOnly:!!fromChart,chart
    };
}
