// Enhance the existing admin blueprint only on phone-sized touch screens.
// Keep the original cards, event listeners, status badges and Firebase bindings.
const phone = matchMedia("(max-width: 760px), (pointer: coarse) and (max-height: 550px) and (max-width: 1000px)");
const byId = id => document.getElementById(id);
const view = byId("campus-map-view");
const shell = document.querySelector(".app-shell");
const map = byId("campus-blueprint");
const demo = document.body.hasAttribute("data-rp-map-demo");
let unmount;
function updateMode() {
    if (demo || phone.matches) {
        if (!unmount && map && view && shell) unmount = mount();
    } else if (unmount) {
        unmount();
        unmount = undefined;
    }
}
if (!map?.querySelector(".room-card")) document.addEventListener("DOMContentLoaded", updateMode);
else updateMode();
phone.addEventListener("change", updateMode);

function mount() {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = new URL("./phone-map.css", import.meta.url).href;
    document.head.append(css);
    const root = document.createElement("section");
    root.className = "rp-map";
    root.setAttribute("aria-label", "Interactive campus map");
    const paths = {
        expand: "M8 3H3V8 M16 3h5v5 M3 16v5h5 M16 21h5v-5",
        shrink: "M8 3v5H3 M16 3v5h5 M3 16h5v5 M16 21v-5h5",
        rotate: "M3 10a9 9 0 0 1 15-5l3 3M21 3v5h-5 M21 14a9 9 0 0 1-15 5l-3-3M3 21v-5h5"
    };
    function icon(name) {
        return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+paths[name]+'"/></svg>';
    }
    root.innerHTML = `
        <div class="rp-map-bar">
            <strong>Campus map</strong>
            <div class="rp-map-buttons">
                <button type="button" data-tool="rotate">${icon("rotate")}Rotate</button>
                <button type="button" data-tool="expand"></button>
            </div>
        </div>
        <div class="rp-map-scroll"><div class="rp-map-sheet"></div></div>
        <div class="rp-map-guide">Swipe to move around the map. Tap Fit to see all rooms.</div>
        <div class="rp-map-footer">
            <button type="button" data-tool="alerts" aria-live="polite"></button>
            <div class="rp-map-zoom">
                <button type="button" data-tool="minus" aria-label="Zoom out">−</button>
                <button type="button" data-tool="fit" aria-label="Fit entire map">Fit</button>
                <button type="button" data-tool="actual" aria-label="Original student map size">1:1</button>
                <button type="button" data-tool="plus" aria-label="Zoom in">+</button>
            </div>
        </div>`;
    const scroll = root.querySelector(".rp-map-scroll");
    const tool = name => root.querySelector('[data-tool="'+name+'"]');
    const anchor = document.createComment("campus blueprint");
    map.before(anchor);
    anchor.after(root);
    const sheet = root.querySelector(".rp-map-sheet");
    sheet.append(map);
    const original = new Map();
    const short = {"Facility Room":"F.R.", "9-A OFFICE":"9-A", "P. OFFICE":"P. Office", "SSIG OFFICE":"SSIG", "SCIENCE LAB":"Sci Lab", "COMP LAB":"ICT", "CANTEEN":"Canteen", "CLINIC":"Clinic"};
    for (const card of map.querySelectorAll(".room-card")) {
        const label = card.querySelector(".room-number");
        const full = label.textContent.trim();
        original.set(card,[card.getAttribute("title"),card.getAttribute("role"),card.getAttribute("tabindex")]);
        card.title = full;
        card.setAttribute("role","button");
        card.tabIndex = 0;
        const slim = document.createElement("span");
        slim.className = "rp-map-code";
        slim.setAttribute("aria-hidden","true");
        const code = short[full] || full;
        if (card.closest(".shs-tier") && /^1[12]-/.test(code)) {
            const [grade, name] = code.split("-");
            slim.append(grade, document.createElement("br"), name.slice(0,4));
        } else slim.textContent = code;
        if (code.length > 7) slim.classList.add("rp-long");
        card.append(slim);
    }
    let full = false, turned = false, zoom = null, nextAlert = 0;
    const body = document.body;
    const stopButton = byId("silence-all");
    const stopPlace = document.createComment("siren control");
    stopButton?.before(stopPlace);
    const visible = () => !!anchor.parentElement?.closest(".app-view:not(.hidden)") && !shell.classList.contains("hidden");
    const activeRooms = () => Array.from(map.querySelectorAll(".emergency-active"));
    function updateAlerts() {
        const active = activeRooms();
        const jump = tool("alerts");
        jump.textContent = active.length === 1 ? "Alert · "+active[0].title :
            active.length ? active.length+" alerts" : map.querySelectorAll(".room-card").length+" rooms";
        jump.disabled = !active.length;
        jump.title = active.length ? "View active room" : "No active rooms";
    }
    // Null requests a fit. 1 is the student form's original size.
    function setZoom(level) {
        if (!scroll.clientWidth || !scroll.clientHeight) return;
        const fit = Math.min(scroll.clientWidth / map.offsetWidth, scroll.clientHeight / 506.05);
        const last = Number(root.style.getPropertyValue("--rp-scale")) || 1;
        const cx = scroll.scrollWidth > scroll.clientWidth ? (scroll.scrollLeft+scroll.clientWidth/2)/last : map.offsetWidth/2;
        const cy = scroll.scrollHeight > scroll.clientHeight ? (scroll.scrollTop+scroll.clientHeight/2)/last : 253;
        const scale = Math.min(3, Math.max(fit,level ?? fit));
        zoom = (level === null || scale === fit) ? null : scale;
        root.style.setProperty("--rp-scale",scale);
        sheet.style.width = map.offsetWidth*scale+"px";
        sheet.style.height = 506.05*scale+"px";
        tool("minus").disabled = zoom === null;
        tool("plus").disabled = scale >= 3;
        tool("actual").setAttribute("aria-pressed",String(scale === 1));
        tool("fit").setAttribute("aria-pressed",String(zoom === null));
        const start = level === 1 && last !== 1;
        root.querySelector(".rp-map-guide").textContent = zoom === null ? "Tap 1:1 for the student map’s original size." : "Swipe to move around the map. Tap Fit to see all rooms.";
        // Keep the current location on rotation and initial stylesheet load.
        if (last === scale) return;
        scroll.scrollLeft = start ? 0 : cx*scale-scroll.clientWidth/2;
        scroll.scrollTop = start ? 0 : cy*scale-scroll.clientHeight/2;
    }
    const resize = new ResizeObserver(()=>setZoom(zoom));
    resize.observe(scroll);
    css.addEventListener("load", () => {
        if (full && zoom === 1) {
            setZoom(1);
            scroll.scrollTo(0,0);
        }
    }, {once:true});
    function display(expanded, rotate=false) {
        const entering = expanded && !full;
        full = expanded && visible();
        turned = full && rotate;
        body.classList.toggle("rp-map-open", full);
        body.classList.toggle("rp-map-turned", turned);
        root.classList.toggle("rp-expanded", full);
        if (full) {
            if (root.parentNode !== body) body.append(root);
            if (stopButton) root.append(stopButton);
        } else {
            if (root.previousSibling !== anchor) anchor.after(root);
            if (stopButton) stopPlace.after(stopButton);
        }
        const expand = tool("expand");
        expand.innerHTML = full ? icon("shrink")+"Exit" : icon("expand")+"Full screen";
        expand.setAttribute("aria-label",full ? "Exit full screen" : "Full screen");
        tool("rotate").setAttribute("aria-pressed",String(turned));
        if (entering) zoom = 1;
        if (!full) zoom = null;
        setZoom(zoom);
        if (entering) scroll.scrollTo(0,0);
    }
    tool("expand").onclick = () => display(!full);
    tool("rotate").onclick = () => display(true,!turned);
    tool("minus").onclick = () => setZoom(Number(root.style.getPropertyValue("--rp-scale"))-.35);
    tool("plus").onclick = () => setZoom(Number(root.style.getPropertyValue("--rp-scale"))+.35);
    tool("actual").onclick = () => { setZoom(1); scroll.scrollTo(0,0); };
    tool("fit").onclick = () => setZoom(null);
    tool("alerts").onclick = () => {
        const active = activeRooms();
        if (active.length) {
            const card = active[nextAlert++ % active.length];
            card.scrollIntoView({block:"center",inline:"center"});
            card.click();
        }
    };
    root.addEventListener("keydown", event => {
        if (event.target.matches(".room-card") && ["Enter"," "].includes(event.key)) {
            event.preventDefault();
            event.target.click();
        }
    });
    const orientation = matchMedia("(orientation: landscape)");
    // Use the actual viewport when the OS turns. Otherwise the rotate
    // control swaps and turns the whole viewer, including its touch targets.
    const orient = () => display(full,false);
    orientation.addEventListener("change", orient);
    function escape(event) {
        if (event.key === "Escape" && full && !document.querySelector(".modal-overlay:not(.hidden)")) display(false);
    }
    document.addEventListener("keydown", escape);
    function syncView() {
        if (!visible() && full) display(false);
        body.classList.toggle("rp-map-shown", visible());
    }
    const changes = new MutationObserver(syncView);
    for (const el of [view,byId("command-center-view"),shell]) changes.observe(el,{attributes:true,attributeFilter:["class"]});
    const alerts = new MutationObserver(updateAlerts);
    alerts.observe(map,{subtree:true,attributes:true,attributeFilter:["class"]});
    display(false);
    syncView();
    updateAlerts();
    return () => {
        changes.disconnect();
        alerts.disconnect();
        resize.disconnect();
        orientation.removeEventListener("change",orient);
        document.removeEventListener("keydown",escape);
        display(false);
        body.classList.remove("rp-map-shown");
        for (const [card,attrs] of original) {
            card.querySelector(".rp-map-code").remove();
            ["title","role","tabindex"].forEach((key,i) => attrs[i]===null?card.removeAttribute(key):card.setAttribute(key,attrs[i]));
        }
        stopPlace.remove();
        anchor.replaceWith(map);
        root.remove();
        css.remove();
    };
}
