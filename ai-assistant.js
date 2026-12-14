import { buildAIContext } from "./ai-context.js";

const AI_ENDPOINT = "/api/ask-ai";
const AI_HISTORY_KEY = "rescuepriority-ai-history";

import { assistantSnapshot } from "./insights.js";

function describeSnapshot(s) {
    if (!s) return "The dashboard has not received incident data yet.";
    const k=s.incidentStatistics;
    const peak=s.peakCount ? " Peak daily count "+s.peakCount+" on "+s.peakDates.join(", ")+"." : "";
    const test=s.chart && s.simulated ? " Includes "+s.simulated+" simulations." : "";
    return s.scope+". "+k.total+(k.total===1?" report, ":" reports, ")+k.active+" active and "+k.resolved+" resolved."+test+peak;
}

function localAnswer(q,s,chart,live) {
    if (/^bro[!?. ]*$/i.test(q))return "What would you like to check? Try “Explain the July pattern” or “How can we improve our school?”";
    if (/\b(bayesian|deterministic|sawtooth|saw-tooth|july pattern|august pattern)\b/i.test(q) || /pattern.*(july|august)/i.test(q))
        return "Figure 2.2 uses a deterministic cycle. July repeats 1, 2, 3, 4, 5 six times and ends at 1 on day 31, for 91 reports. Figure 2.1 uses 88 randomized reports in August. The manuscript does not describe a Bayesian model.";
    if (/\b(manuscript|paper|figures?)\b/i.test(q) && /discrepan|match|differ|total|inconsisten/i.test(q))
        return "The daily figures total 91 reports in July and 88 in August. July’s resolution and time-of-day charts total 180 and 181. August’s resolution discussion and time-of-day chart each total 185. See Paper figures in Analytics to compare the published values.";
    if (/^(hi|hey|hello|good (morning|evening|afternoon))[.!? ]*$/i.test(q))
        return "Hello! I can summarize today’s reports, explain a chart or compare the July and August simulations.";
    if (/^(?:([a-z]{1,2})\1+|test|testing|help|\?+)[.!? ]*$/i.test(q))
        return "The dashboard assistant is ready. Try “Compare the July and August simulations” or “Summarize today’s reports.”";
    if (/\b(generate|create|make|open)\b.*\b(chart|graph)\b/i.test(q))
        return "Open Analytics, choose Live data or July & August 2026, then pick a month. Charts update immediately.";
    if (!chart) {
        const names=["January","February","March","April","May","June","July","August","September","October","November","December"];
        const requested=names.map((name,i)=>new RegExp("\\b"+name+"\\b", "i").test(q)?i+1:0).filter(Boolean);
        const years=[...new Set(q.match(/\b20\d\d\b/g)||[])];
        const year=years[0]||String(new Date(Date.now()+8*3600000).getUTCFullYear());
        if (requested.length && years.length<=1 && !/^may (i|we|you)\b/i.test(q)) {
            const study=/simulat|study|test data|dataset|research|demo/i.test(q) ||
                (year==="2026" && requested.join(",")==="7,8" && !/\b(live|real|actual)\b/i.test(q));
            const rows=requested.map(n=>assistantSnapshot(study?"study":"live",year+"-"+String(n).padStart(2,"0")));
            if(rows.some(r=>!r)) return describeSnapshot(null);
            const lines=[study?"Built-in simulation":"Live records excluding tests",...rows.map(r=>r.summary)];
            if(rows.length===2 && rows.every(r=>r.incidentStatistics.total>0)){
                const diff=rows[1].incidentStatistics.total-rows[0].incidentStatistics.total;
                lines.push(diff ? names[requested[1]-1]+" had "+Math.abs(diff)+(diff>0?" more":" fewer")+(study?" simulated":"")+" reports." : "The two months had the same total.");
            }
            return lines.join("\n");
        }
    }
    if (!s) return "";
    if (chart) {
        const intro=describeSnapshot(s);
        if (/top sections|violation/i.test(q)) return "The Sections chart compares incidents and violations by section for the selected period. Open the chart to read the individual counts.";
        if (/classroom|areas?\b/i.test(q)) return s.scope+". "+(s.topClassrooms.length?
            "Top classrooms by reports — "+s.topClassrooms.map(r=>r.label+" ("+r.count+")").join(", ")+".":"No classroom reports in this selection.");
        if (/resolution/i.test(q)) return s.scope+". Average time to resolve — "+s.incidentStatistics.avgResolutionLabel+". "+s.resolution.map(r=>r.label+" ("+r.count+")").join(", ")+".";
        if (/time of day/i.test(q)) return s.scope+". "+s.timeOfDay.map(r=>r.label+" ("+r.count+")").join(", ")+". Times use the Philippines time zone.";
        if (/chart mean|how many|total|summari[sz]e|peak|busiest/i.test(q)) return intro;
        if (s.localOnly) return "Local chart summary. "+intro+" File previews stay on this device. Ask about resolution, classrooms or time of day.";
        return "";
    }
    if (/\b(today|today’s|today's)\b/i.test(q) && /incident|report|data|summar/i.test(q))
        return "Today in Philippine time, "+s.today+" incident reports were filed. This count excludes simulations.";
    if (/\b(yesterday|week|month|year|last|january|february|march|april|may|june|july|august|september|october|november|december|20\d\d)\b/i.test(q)) return "";
    if (/campus status|currently in emergency|active emergenc|current emergenc/i.test(q)) {
        const names=live.activeEmergencies.map(r=>r.name);
        return "Latest dashboard snapshot. "+(names.length ? "Emergency flags at "+names.join(", ")+".":"No emergency flags in the received facility data.")+" "+describeSnapshot(s);
    }
    if (/student.*(highest|most|top)|top students/i.test(q)) {
        const violations=/violation/i.test(q);
        const list=violations?live.violationStatistics.topStudents:live.studentIncidentStatistics.topStudents;
        return list?.length ? "Recorded "+(violations?"violations":"incidents")+" by student — "+list.slice(0,5).map(r=>r.name+" ("+(violations?r.violationCount:r.incidentCount)+")").join(", ")+".":"No student rankings in the received records.";
    }
    if (/incident types?|most common type/i.test(q))
        return live.incidentTypeStatistics.length ? "Live incident types — "+live.incidentTypeStatistics.map(r=>r.type+" ("+r.count+")").join(", ")+".":"No live incident types to rank.";
    if (/(classroom|area|zone).*(most|highest)|top classroom/i.test(q)) {
        const list=/zone|area/i.test(q)?live.topClassroomsAndZones.topZones:live.topClassroomsAndZones.topClassrooms;
        return list.length?"Live records — "+list.map(r=>(r.name || r.zone)+" ("+r.count+")").join(", ")+".":"No live classroom reports to rank.";
    }
    if (/^(how many|show.*total|total|number of|summari[sz]e).*(incident|report|resolved)/i.test(q)) return describeSnapshot(s);
    return "";
}

// Both chat views use one deadline. A file preview never goes to a provider.
export async function dashboardReply(question,history,chart=false) {
    const snapshot=assistantSnapshot(chart?"chart":"live");
    const live=chart?null:buildAIContext();
    const direct=localAnswer(question,snapshot,chart,live);
    if (direct) return {answer:direct,local:true};
    if(!snapshot) return {answer:describeSnapshot(null),local:true};
    if(snapshot.localOnly) return {answer:describeSnapshot(snapshot),local:true};
    const context=chart?snapshot:{
        ...snapshot,activeEmergencies:live.activeEmergencies.map(({name,zone})=>({name,zone})),
        incidentTypeStatistics:live.incidentTypeStatistics,
        resolutionStatistics:live.resolutionStatistics,
        topClassroomsAndZones:live.topClassroomsAndZones,
        recentIncidents:live.recentIncidents.map(({classroom,status,timestamp,incidentType})=>({classroom,status,timestamp,incidentType}))
    };
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),12500);
    let reason="The online assistant is unavailable.";
    try {
        const response=await fetch(AI_ENDPOINT,{
            method:"POST",headers:{"Content-Type":"application/json"},signal:controller.signal,
            body:JSON.stringify({question,context,history:history.filter(m=>m.online===true).slice(-6)})
        });
        const data=await response.json();
        if(response.ok && typeof data.answer==="string" && data.answer.trim()) return {answer:data.answer,local:data.mode==="instant",source:data.mode==="instant"?"Dashboard":("Online · "+(data.provider||"AI")+(data.model?" · "+data.model:""))};
        if(typeof data.error==="string")reason=data.error;
    } catch(err) {
        if(controller.signal.aborted)reason="The online request timed out.";
        else if(err instanceof SyntaxError)reason="The server did not return a chat response.";
        else reason="The chat server could not be reached.";
    } finally { clearTimeout(timer); }
    // Make the fallback relevant and identify it separately from a model answer.
    let suggestion="";
    const top=snapshot.topClassrooms?.[0];
    const n=snapshot.incidentStatistics?.total;
    if(!chart && /improv|better|prevent|prioriti[sz]|recommend|what (can|should) we/i.test(question)){
        const next=top ? "Review the "+top.count+" reports for "+top.label+" with staff. Check whether repeated reports describe the same event before drawing conclusions." :
            "Start a weekly review of reports by location and time. Check for missing reports and duplicates.";
        const duration=snapshot.incidentStatistics.avgResolutionLabel;
        const baseline=duration && duration!=="Not enough data"?" The average time to close a report is "+duration+". That does not measure when help arrived.":"";
        suggestion="Based on "+n+" live reports, excluding simulations, here are three steps.\n1. "+next+
            "\n2. Record when staff acknowledge a report and when help arrives."+baseline+
            "\n3. Run a scheduled practice drill, then compare acknowledgment times with the next drill.";
    }
    return {answer:reason+"\n\n"+(suggestion||"Local dashboard summary. "+describeSnapshot(snapshot)),local:true,source:"Local fallback"};
}

function loadHistory() {
    try {
        const value = JSON.parse(sessionStorage.getItem(AI_HISTORY_KEY) || "[]");
        return Array.isArray(value) ? value.slice(-12) : [];
    } catch {
        return [];
    }
}

function initAIAssistant() {
    const form = document.getElementById("ai-chat-form");
    const input = document.getElementById("ai-chat-input");
    const messagesEl = document.getElementById("ai-chat-messages");
    const emptyState = document.getElementById("ai-chat-empty-state");
    const clearBtn = document.getElementById("ai-chat-clear");
    const sendBtn = document.getElementById("ai-chat-send");
    const promptButtons = document.querySelectorAll(".ai-suggested-prompt");

    if (!form || !input || !messagesEl) return;
    let conversation = loadHistory();

    function saveHistory() {
        try {
            sessionStorage.setItem(AI_HISTORY_KEY, JSON.stringify(conversation.slice(-12)));
        } catch {
            // The assistant still works when private browsing blocks storage.
        }
    }

    function addMessage(role, text, source) {
        const bubble = document.createElement("div");
        bubble.className = `ai-chat-bubble ai-chat-bubble-${role}`;
        bubble.textContent = text;
        if(role==="assistant" && source){
            const label=document.createElement("small");
            label.style.cssText="display:block;margin-top:7px;opacity:.8;font-size:11px;overflow-wrap:anywhere";
            label.textContent=source;
            bubble.append(label);
        }
        messagesEl.appendChild(bubble);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        return bubble;
    }

    function addTypingBubble() {
        const bubble = document.createElement("div");
        bubble.className = "ai-chat-bubble ai-chat-bubble-assistant ai-chat-bubble-typing";
        bubble.innerHTML = `<span class="ai-typing-dot"></span><span class="ai-typing-dot"></span><span class="ai-typing-dot"></span>`;
        messagesEl.appendChild(bubble);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        return bubble;
    }

    if (conversation.length) {
        if (emptyState) emptyState.classList.add("hidden");
        conversation.forEach(item => addMessage(item.role, item.content, item.source));
    }

    let generation=0;
    async function askAI(question) {
        const turn=++generation;
        const typing=addTypingBubble();
        if (sendBtn) sendBtn.disabled=true;
        try {
            const {answer,local,source}=await dashboardReply(question,conversation,false);
            if (turn!==generation) return;
            addMessage("assistant",answer,source||"Dashboard");
            conversation.push({role:"user",content:question,online:!local},{role:"assistant",content:answer,source:source||"Dashboard",online:!local});
            conversation=conversation.slice(-12);
            saveHistory();
        } catch(error) {
            if(turn===generation) addMessage("assistant","The dashboard data could not be read. Refresh the page and try again.");
            console.error("[dashboard chat]",error.name);
        } finally {
            typing.remove();
            if(turn===generation && sendBtn)sendBtn.disabled=false;
        }
    }

    promptButtons.forEach(button => {
        button.addEventListener("click", () => {
            input.value = button.textContent;
            input.focus();
        });
    });

    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text || sendBtn?.disabled) return;

        if (emptyState) emptyState.classList.add("hidden");
        addMessage("user", text);
        input.value = "";

        askAI(text);
    });

    if (clearBtn) {
        clearBtn.addEventListener("click", () => {
            generation++;
            if(sendBtn) sendBtn.disabled=false;
            messagesEl.innerHTML = "";
            conversation = [];
            try { sessionStorage.removeItem(AI_HISTORY_KEY); } catch { /* no-op */ }
            if (emptyState) emptyState.classList.remove("hidden");
        });
    }
}

document.addEventListener("DOMContentLoaded", initAIAssistant);
