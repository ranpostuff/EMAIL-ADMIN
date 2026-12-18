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
const ctx=vm.createContext({incidents:[],acknowledgedSirens:new Set()});
const run=code=>vm.runInContext(code,ctx);
run(src.slice(src.indexOf("function createSirenBuffer"),src.indexOf("function setupAlarm()")));
for(const rate of [44100,48000]) {
    const samples=new Float32Array(rate);
    ctx.audio={sampleRate:rate,createBuffer:()=>({getChannelData:()=>samples})};
    run("createSirenBuffer(audio)");
    // Every 10 ms window has sound, including the loop seam.
    const n=rate/100;
    for(let start=-Math.floor(n/2);start<rate;start+=n){
        let energy=0;
        for(let i=start;i<start+n;i++){
            const sample=samples[(i+rate)%rate];
            assert(Math.abs(sample)<1);
            energy+=sample*sample;
        }
        assert(Math.sqrt(energy/n)>0.45);
    }
    assert(Math.abs(samples[0]-samples[rate-1])<0.17);
}
const pending=()=>run("pendingSirens().length");
assert.equal(pending(),0);
ctx.incidents.push({key:"a",status:"Active",helpNotifiedAt:1});
assert.equal(pending(),0);
ctx.incidents.push({key:"b",status:"Active"},{key:"c",status:"Active"});
assert.equal(pending(),2);
ctx.acknowledgedSirens.add("b");
assert.equal(pending(),1);
ctx.incidents[2].helpNotifiedAt=2;
assert.equal(pending(),0);
delete ctx.incidents[2].helpNotifiedAt;
assert.equal(pending(),1);
ctx.incidents[2].status="Resolved";
assert.equal(pending(),0);
console.log("Passed push, notification click, continuous waveform and incident checks");
