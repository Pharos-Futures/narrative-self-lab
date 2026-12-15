"use strict";
/* The shared lab. Settings, results and saved experiments live on the server, so everyone who signs in sees the same
   ones. This file talks to the server; app.js draws the screens. */
const LAB={settings:null,models:[],status:null,epoch:null,next:0,queue:[],error:null,flushing:false,booted:false,flushTimer:null};

async function api(path,opts){
  const o={...(opts||{})};if(o.body&&typeof o.body!=="string")o.body=JSON.stringify(o.body);
  const r=await fetch(path,{headers:{"content-type":"application/json"},...o});
  if(r.status===401){location.href="/login";throw Object.assign(new Error("Not signed in."),{code:"not_granted",status:401});}
  const j=await r.json().catch(()=>({}));
  if(!r.ok)throw Object.assign(new Error(j.message||("HTTP "+r.status)),{code:j.code,status:r.status});
  return j;
}

/* ---- start up ---- */
async function labBoot(){
  const[st,se,rs,ex]=await Promise.allSettled([api("/api/status"),api("/api/settings"),api("/api/results?after=0"),api("/api/experiments")]);
  if(se.status==="rejected")throw se.reason;
  LAB.settings=se.value.settings;
  if(st.status==="fulfilled")LAB.status=st.value;
  if(rs.status==="fulfilled"){RES=rs.value.records;LAB.epoch=rs.value.epoch;LAB.next=rs.value.next;}else LAB.error=rs.reason.message;
  if(ex.status==="fulfilled"){EXPS=ex.value.experiments;EXPS_SYNCED=new Map(EXPS.map(e=>[e.id,JSON.stringify(e)]));}
  setFocusModels(LAB.settings.models);
  LAB.booted=true;
  labLoadModels();
  setInterval(labPoll,10000);
  addEventListener("beforeunload",e=>{if(LAB.queue.length){e.preventDefault();e.returnValue="";}});
}
async function labLoadModels(){
  try{
    const j=await api("/api/models");LAB.models=j.models||[];
    for(const m of LAB.models)MODEL_NAMES[m.id]=String(m.name||m.id).replace(/^[^:]+:\s*/,"");
    setFocusModels(LAB.settings.models);
    if(typeof labRefresh==="function")labRefresh(true);
  }catch(e){}
}
async function labStatus(){try{LAB.status=await api("/api/status");}catch(e){LAB.status=null;}return LAB.status;}

/* ---- results ---- */
function labMerge(records,reset){
  const pend=new Set(LAB.queue.map(r=>r.key));
  const by=new Map((reset?[]:RES).map(r=>[r.key,r]));
  for(const r of records)if(!pend.has(r.key))by.set(r.key,r);
  RES=[...by.values()];
}
async function labPoll(){
  if(document.hidden||!LAB.booted)return;
  try{
    const j=await api("/api/results?after="+LAB.next+"&epoch="+encodeURIComponent(LAB.epoch||""));
    LAB.error=null;
    const changed=j.reset||j.records.length>0;
    if(changed)labMerge(j.records,j.reset);
    LAB.epoch=j.epoch;LAB.next=j.next;
    if(changed&&typeof labRefresh==="function")labRefresh(false);
  }catch(e){LAB.error=e.message;}
  renderSync();
}
function labPush(rec){
  LAB.queue=LAB.queue.filter(r=>r.key!==rec.key);LAB.queue.push(rec);renderSync();
  if(!LAB.flushTimer)LAB.flushTimer=setTimeout(labFlush,700);
}
async function labFlush(){
  LAB.flushTimer=null;
  if(LAB.flushing||!LAB.queue.length)return;
  LAB.flushing=true;
  try{
    while(LAB.queue.length){
      const batch=LAB.queue.slice(0,50);
      await api("/api/results",{method:"POST",body:{records:batch}});
      LAB.queue=LAB.queue.filter(r=>!batch.includes(r));LAB.error=null;renderSync();
    }
  }catch(e){LAB.error="Could not save to the shared lab: "+e.message;LAB.flushTimer=setTimeout(labFlush,5000);}
  LAB.flushing=false;renderSync();
}
function renderSync(){
  const el=document.getElementById("sync");if(!el)return;
  el.className="hint";el.style.margin="0";
  if(LAB.error){el.textContent="⚠ "+LAB.error;el.style.color="var(--bad)";}
  else if(LAB.queue.length){el.textContent="Saving "+LAB.queue.length+" result"+(LAB.queue.length===1?"":"s")+" to the shared lab…";el.style.color="";}
  else{el.textContent="Shared lab: "+RES.filter(r=>r.ok).length+" results saved";el.style.color="";}
}
async function labClear(){
  const j=await api("/api/results/clear",{method:"POST",body:{confirm:true}});
  RES=[];LAB.queue=[];LAB.epoch=j.epoch;LAB.next=0;renderSync();
}

/* ---- saved experiments ---- */
let expChain=Promise.resolve();
function labSyncExps(){
  expChain=expChain.then(async()=>{
    try{
      for(const e of [...EXPS]){const j=JSON.stringify(e);if(EXPS_SYNCED.get(e.id)!==j){await api("/api/experiments",{method:"POST",body:{experiment:e}});EXPS_SYNCED.set(e.id,j);}}
      for(const id of [...EXPS_SYNCED.keys()])if(!EXPS.some(e=>e.id===id)){await api("/api/experiments?id="+encodeURIComponent(id),{method:"DELETE"});EXPS_SYNCED.delete(id);}
    }catch(e){alert("Could not save to the shared lab: "+e.message);}
  });
  return expChain;
}
async function labReloadExps(){try{const j=await api("/api/experiments");EXPS=j.experiments;EXPS_SYNCED=new Map(EXPS.map(e=>[e.id,JSON.stringify(e)]));}catch(e){}}

/* ---- settings ---- */
async function labSaveSettings(patch){
  const j=await api("/api/settings",{method:"PUT",body:patch});
  LAB.settings=j.settings;setFocusModels(LAB.settings.models);return LAB.settings;
}

/* ---- what this browser kept from before the shared lab ---- */
const localInfo=()=>({results:(LOCAL_RES||[]).filter(r=>r&&r.ok).length,exps:(LOCAL_EXPS||[]).length});
async function labUploadLocal(){
  const have=new Map(RES.map(r=>[r.key,r]));
  const recs=(LOCAL_RES||[]).filter(r=>r&&r.key&&(!have.has(r.key)||(r.ok&&!have.get(r.key).ok)));
  for(let i=0;i<recs.length;i+=40)await api("/api/results",{method:"POST",body:{records:recs.slice(i,i+40)}});
  for(const e of LOCAL_EXPS||[])if(!EXPS.some(x=>x.id===e.id))await api("/api/experiments",{method:"POST",body:{experiment:e}});
  try{localStorage.removeItem("nsl-pending");localStorage.removeItem(LS_EXP);}catch(e){}
  LOCAL_RES=[];LOCAL_EXPS=[];
  await labPoll();await labReloadExps();
}
function labDiscardLocal(){try{localStorage.removeItem("nsl-pending");localStorage.removeItem(LS_EXP);}catch(e){}LOCAL_RES=[];LOCAL_EXPS=[];}
