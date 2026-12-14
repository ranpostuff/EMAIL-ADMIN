import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
const read = path => readFileSync(new URL("../"+path,import.meta.url),"utf8");
const handlers = {};
let shown, focused = false, sent;
const self = {
    addEventListener(name, handler) { handlers[name] = handler; },
    registration: { showNotification(title,options) { shown = {title,options}; return Promise.resolve(); } },
    clients: { matchAll: async () => [{url:"https://example.org/",focus(){focused=true;}}] }
};
vm.runInNewContext(read("firebase-messaging-sw.js"),{self,URL});
const admin = {
    database:()=>({ref:()=>({get:async()=>({val:()=>({android:{},iphone:{}})})})}),
    messaging:()=>({sendEachForMulticast:async message=>{
        sent=message;
        return {responses:[{},{}],successCount:2,failureCount:0};
    }})
};
const api=read("api/incident-alert.js");
const send=vm.runInNewContext(api.slice(api.indexOf("async function sendPushToAllDevices"))+"\nsendPushToAllDevices",{admin});
await send({isTestData:true,studentName:"PRIVATE"},"a");
assert.equal(sent.tokens.length,2);
assert.equal(sent.webpush.headers.Urgency,"high");
assert(!JSON.stringify(sent).includes("PRIVATE"));
let done;
const waitUntil = p => {done=p;};
handlers.push({data:{json:()=>sent},waitUntil});
await done;
assert.match(shown.title,/TEST/);
assert.equal(shown.options.tag,"incident-a");
handlers.notificationclick({notification:{close(){}},waitUntil});
await done;
assert(focused);
const src=read("emergency-alert.js");
const ctx=vm.createContext({incidents:[],acknowledgedSirens:new Set(),document:{getElementById:()=>({})}});
const run=code=>vm.runInContext(code,ctx);
run(src.slice(src.indexOf("let alarmContext;"),src.indexOf("function setupAlarm()")));
run("alarmContext={state:'running',createBufferSource:()=>({start(){},stop(){},connect(){},disconnect(){}})}");
const ringing=()=>run("syncBuzz(); !!alarmSource?.loop");
assert(!ringing());
ctx.incidents.push({key:"a",status:"Active",helpNotifiedAt:1});
assert(ringing());
ctx.incidents.push({key:"b",status:"Active"});
ctx.acknowledgedSirens.add("a");
assert(ringing());
ctx.acknowledgedSirens.add("b");
assert(!ringing());
ctx.incidents.push({key:"c",status:"Active"});
assert(ringing());
ctx.incidents[2].status="Resolved";
assert(!ringing());
console.log("Passed mocked push, notification click and siren checks");
