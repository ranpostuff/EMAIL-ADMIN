/* RescuePriority AI backend: NVIDIA primary, Gemini fallback. */
import { createHash } from "node:crypto";

const NVIDIA_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const NVIDIA_MODEL = process.env.NVIDIA_MODEL?.trim() || "nvidia/nemotron-3.5-lightning-30b-a3b";
const GEMINI_MODEL = (process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite").replace(/^models\//,"");
const GEMINI_ROOT = "https://generativelanguage.googleapis.com/v1beta/models";
const TOTAL_MS = 9400;
const cacheModels = new Map();
const CACHE_TTL_MS = 2 * 60 * 1000;
const CACHE_MAX_ENTRIES = 80;
const responseCache = globalThis.__rescuePriorityAICache || new Map();
globalThis.__rescuePriorityAICache = responseCache;

const SYSTEM_PROMPT = `You are the RescuePriority Emergency Operations Assistant for MCNHS administrators.

You receive a compact JSON snapshot of current RescuePriority data. Read the scope first. Never mix a filtered research simulation with live emergencies. It can include active emergencies, incident totals, recent incidents, top classrooms and zones, exact student incident rankings, incident types, violation statistics, a 30-day trend, resolution statistics, and time-of-day statistics.

Rules:
- Ground every factual statement in the supplied data. Never invent a student, incident, classroom, adviser, statistic, cause, or emergency condition.
- Treat student information as sensitive. Mention a student by name only when the administrator's question specifically requires student-level information.
- Distinguish recorded facts from possible interpretations.
- Never diagnose a student or make punitive, medical, or psychological conclusions from incident counts.
- If data is missing, incomplete, or tied, say so plainly.
- You are read-only and advisory. Never claim you changed records or guarantee safety.
- Prefer concise answers. Use plain text, short paragraphs, and numbered lists. Do not use Markdown symbols.
- For analysis, state what the data shows, what it may mean, and 2–4 practical next actions.`;

function normalizeHistory(history) {
    if (!Array.isArray(history)) return [];
    return history
        .filter(item => item && (item.role === "user" || item.role === "assistant") && typeof item.content === "string")
        .slice(-8)
        .map(item => ({ role: item.role, content: item.content.trim().slice(0, 1600) }))
        .filter(item => item.content);
}

function cleanAnswer(value) {
    if (!value || typeof value !== "string") return "";
    return value.trim()
        .replace(/\*\*(.*?)\*\*/g, "$1")
        .replace(/(?<!\*)\*(?!\*)([^*\n]+)\*(?!\*)/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/^[\*-]\s+/gm, "• ");
}

function isDeepAnalysis(question) {
    return /\b(analy[sz]e|analysis|why|pattern|trend|compare|prevent|recommend|prioriti[sz]e|risk|explain|improve)\b/i.test(question);
}

function formatRanking(rows, countKey, noun) {
    if (!Array.isArray(rows) || rows.length === 0) return `There are no recorded ${noun} rankings in the current data.`;
    const highest = Number(rows[0][countKey]) || 0;
    const tied = rows.filter(row => (Number(row[countKey]) || 0) === highest);
    const heading = tied.length > 1 ? `There is a tie at ${highest} ${noun}:` : `The highest recorded count is ${highest} ${noun}:`;
    return `${heading}\n${rows.slice(0, 5).map((row, index) => `${index + 1}. ${row.name || row.zone || "Unknown"} — ${Number(row[countKey]) || 0}`).join("\n")}`;
}

function tryFastAnswer(question, context) {
    const q = question.toLowerCase();
    if (/^(hi|hello|hey|good (morning|evening|afternoon))[.!? ]*$/i.test(q)) return "Hello! I can summarize reports, compare months or explain the charts.";
    if (!context?.incidentStatistics || context.chart || /\b(today|yesterday|week|month|july|august)\b/i.test(q)) return "";
    const stats = context.incidentStatistics;

    if (/(who|which|show|list|top).*(student).*(most|highest|top|incident)|student.*(most|highest).*incident/.test(q)) {
        return formatRanking(context?.studentIncidentStatistics?.topStudents, "incidentCount", "incidents");
    }
    if (/(who|which|show|list|top).*(student).*(most|highest|top|violation)|student.*(most|highest).*violation/.test(q)) {
        return formatRanking(context?.violationStatistics?.topStudents, "violationCount", "violations");
    }
    if (/(which|what|show|top).*(classroom|area|zone).*(most|highest|top).*incident/.test(q)) {
        return formatRanking(context?.topClassroomsAndZones?.topClassrooms, "count", "incidents");
    }
    if (/how many.*(active emergenc|active incident)|number of.*active/.test(q)) {
        return `There ${Number(stats.active) === 1 ? "is" : "are"} ${Number(stats.active) || 0} active incident${Number(stats.active) === 1 ? "" : "s"} in the current records.`;
    }
    if (/how many.*resolved|number of.*resolved/.test(q)) {
        return `${Number(stats.resolved) || 0} incidents are recorded as resolved.`;
    }
    if (/how many.*incident|total.*incident|number of.*incident/.test(q) && !isDeepAnalysis(question)) {
        return `There are ${Number(stats.total) || 0} recorded incidents: ${Number(stats.active) || 0} active and ${Number(stats.resolved) || 0} resolved.`;
    }
    if (/which.*(classroom|area).*(emergency)|current.*emergenc/.test(q) && !isDeepAnalysis(question)) {
        const active = Array.isArray(context?.activeEmergencies) ? context.activeEmergencies : [];
        if (!active.length) return "No facilities are currently flagged as being in an emergency state.";
        return `Currently flagged facilities:\n${active.map((item, index) => `${index + 1}. ${item.name}${item.zone ? ` — ${item.zone}` : ""}`).join("\n")}`;
    }
    return "";
}

function cacheKey(question, context, history) {
    const stableContext = { ...(context || {}) };
    delete stableContext.generatedAt;
    return createHash("sha256")
        .update(JSON.stringify({ question: question.toLowerCase(), context: stableContext, history }))
        .digest("hex");
}

function readCache(key) {
    const item = responseCache.get(key);
    if (!item) return null;
    if (Date.now() - item.createdAt > CACHE_TTL_MS) {
        responseCache.delete(key);
        return null;
    }
    return item;
}

function writeCache(key, answer, provider, model) {
    if (responseCache.size >= CACHE_MAX_ENTRIES) responseCache.delete(responseCache.keys().next().value);
    responseCache.set(key, { answer, provider, model, createdAt: Date.now() });
}


// Bound the full response (including JSON decoding) and leave time for fallback.
async function receive(url, options, deadline) {
    const remaining=deadline-Date.now();
    if (remaining<=0) throw new Error("timeout");
    const abort=new AbortController();
    const timer=setTimeout(()=>abort.abort(),remaining);
    try {
        const response=await fetch(url,{...options,signal:abort.signal});
        if(!response.ok) {
            const group = ({401:"access",403:"access",404:"model",429:"quota",408:"timeout",504:"timeout"})[response.status];
            if(response.status===400) {
                const detail=await response.json().catch(()=>({}));
                if(/api.?key/i.test(detail.error?.message || "")) throw new Error("access");
            }
            throw new Error(group || (response.status===400?"request":"unavailable"));
        }
        return await response.json();
    } catch(err) {
        if(abort.signal.aborted || err.name==="AbortError") throw new Error("timeout");
        throw err;
    } finally {clearTimeout(timer);}
}

async function runProvider(service, key, context, history, question, deadline) {
    const nvidia=service==="NVIDIA";
    const headers=nvidia?{Authorization:"Bearer "+key}:{"x-goog-api-key":key};
    const prompt="Dashboard snapshot (JSON)\n"+JSON.stringify(context)+"\n\nAdministrator question\n"+question;
    const modelKey=service+":"+createHash("sha256").update(key).digest("hex").slice(0,16);
    const preferred=nvidia?NVIDIA_MODEL:GEMINI_MODEL;
    const saved=cacheModels.get(modelKey);
    let model=saved?.until>Date.now()?saved.model:preferred;
    const candidates=nvidia?
        ["nvidia/nemotron-3.5-lightning-30b-a3b","google/gemma-3-12b-it","google/gemma-3-4b-it","nvidia/nemotron-3.5-bolt-e4b","nvidia/nemotron-3-ultra-550b-a55b"]:
        ["gemini-3.5-flash-lite","gemini-3.6-flash","gemini-3.1-flash-lite","gemini-3.8-flash"];
    const catalogURL=nvidia?"https://integrate.api.nvidia.com/v1/models":GEMINI_ROOT+"?pageSize=1000";
    async function replacements(){
        // Prefer text chat models advertised by the provider. Do not send a
        // question to embeddings, safety classifiers or other specialist APIs.
        try {
            const catalog=await receive(catalogURL,{headers},Math.min(deadline,Date.now()+1350));
            const available=nvidia?catalog.data?.map(m=>m.id):catalog.models?.filter(m=>m.supportedGenerationMethods?.includes("generateContent")).map(m=>m.name.replace(/^models\//,""));
            if(available?.length){
                const known=candidates.filter(id=>available.includes(id));
                const related=available.filter(id=>nvidia?
                    /^(nvidia\/nemotron-[0-9.]+-(?:lightning|bolt|nano)-[a-z0-9-]+|google\/gemma-[0-9.-]+b-it|meta\/llama-[0-9.-]+b-instruct)$/i.test(id):
                    /^gemini-[0-9.]+-flash(-lite)?$/.test(id));
                const pool=[...new Set([...known,...related])];
                if(pool.length)return pool;
            }
        } catch(err) {
            if (["quota","access"].includes(err.message))throw err;
        }
        return candidates;
    }
    const generate=async ()=>{
        const url=nvidia?NVIDIA_URL:GEMINI_ROOT+"/"+encodeURIComponent(model)+":generateContent";
        const body=nvidia?{
            model,messages:[{role:"system",content:SYSTEM_PROMPT},...history,{role:"user",content:prompt}],
            max_tokens:700,stream:false
        }:{
            systemInstruction:{parts:[{text:SYSTEM_PROMPT}]},
            contents:[...history.map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]})),
                {role:"user",parts:[{text:prompt}]}],
            generationConfig:{maxOutputTokens:1024}
        };
        if(nvidia && model.startsWith("google/gemma-")) {
            body.messages=[{role:"user",content:SYSTEM_PROMPT+"\n"+prompt}];
        }
        if(nvidia && model.startsWith("nvidia/nemotron-3")) {
            body.chat_template_kwargs={enable_thinking:false};
        }
        const data=await receive(url,{method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify(body)},deadline);
        const answer=cleanAnswer(nvidia ? data.choices?.[0]?.message?.content :
            data.candidates?.[0]?.content?.parts?.filter(p=>!p.thought).map(p=>p.text||"").join(""));
        if(!answer)throw new Error("empty");
        return answer;
    };
    let options=null;
    const tried=new Set();
    let lastError;
    while (model && tried.size<3 && Date.now()<deadline) {
        tried.add(model);
        try {
            const answer=await generate();
            cacheModels.set(modelKey,{model,until:Date.now()+30*60*1000});
            return {answer,model};
        } catch(err) {
            lastError=err;
            if(!["model","request","empty"].includes(err.message)) throw err;
            cacheModels.delete(modelKey);
            if (!options) options=await replacements();
            model=options.find(id=>!tried.has(id));
        }
    }
    throw lastError || new Error("timeout");
}

export default async function handler(req, res) {
    if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return res.status(405).json({ error: "Method not allowed" });
    }
    const { question, context, history } = req.body || {};
    if (!question || typeof question !== "string" || !question.trim()) return res.status(400).json({ error: "A question is required." });

    const trimmedQuestion = question.trim().slice(0, 1200);
    const safeContext = context && typeof context === "object" ? context : {};
    if (JSON.stringify(safeContext).length > 180000) return res.status(413).json({ error: "The dashboard data snapshot is too large." });
    const safeHistory = normalizeHistory(history);

    const fastAnswer = tryFastAnswer(trimmedQuestion, safeContext);
    if (fastAnswer) return res.status(200).json({ answer: fastAnswer, provider: "RescuePriority Analytics", mode: "instant" });

    const key = cacheKey(trimmedQuestion, safeContext, safeHistory);
    const cached = readCache(key);
    if (cached) return res.status(200).json({ answer: cached.answer, provider: cached.provider, model:cached.model, cached: true });

    const providers=[["NVIDIA",process.env.NVIDIA_API_KEY?.trim()],["Gemini",process.env.GEMINI_API_KEY?.trim()]].filter(([,token])=>token);
    const expires=Date.now()+TOTAL_MS;
    const failures=[];
    for (const [i,[service,token]] of providers.entries()) {
        try {
            const deadline=i===0 && providers.length>1 ? Math.min(expires,Date.now()+4600) : expires;
            const {answer,model}=await runProvider(service,token,safeContext,safeHistory,trimmedQuestion,deadline);
            writeCache(key,answer,service,model);
            return res.status(200).json({answer,provider:service,model,mode:"online"});
        } catch(err) {
            const code=["timeout","access","model","request","quota","empty"].includes(err.message)?err.message:"unavailable";
            failures.push(code);
            console.warn("[ask-ai]",service,code);
        }
    }
    const reasons={
        timeout:"The online assistant timed out.",
        access:"The provider rejected a key or denied model access. Check the production API keys in Vercel.",
        model:"No supported chat model answered. Check which text models your production key can access.",
        quota:"The provider reached its request or quota limit. Check the provider quota before retrying.",
        empty:"The provider returned an empty answer.",
        request:"The provider rejected the model or request settings.",
        unavailable:"The online provider is unavailable.",
        missing:"No AI key is configured. Add NVIDIA_API_KEY or GEMINI_API_KEY to Vercel Production and redeploy."
    };
    const codes=failures.length?[...new Set(failures)]:["missing"];
    return res.status(codes.includes("quota")?429:codes[0]==="timeout"?504:503)
        .json({error:codes.map(c=>reasons[c]).join(" "),codes,providers:providers.map(([name],i)=>({name,code:failures[i]}))});
}
