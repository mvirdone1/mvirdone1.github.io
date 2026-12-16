// ski-forecast.js - GEPS ski forecast compare (needs Chart.js and ski-areas.js loaded first)
const PRESETS = SKI_AREAS.areas;   // data lives in ski-areas.js
const label = p => p.region ? `${p.name}, ${p.region}` : p.name;
const DEFAULTS = ['mammoth','bigsky','solitude'];
const COLORS = ['#2563eb','#ef4444','#10b981','#f59e0b','#a855f7'];
const MAX = 5;
const $ = id => document.getElementById(id);
const st = {list:[], units:'imp', days:16, cum:true, theme:'auto', src:'geps'};
const cache = new Map();
let charts = [];
let renderSeq = 0;

/* ---------- list / persistence ---------- */
const clean = s => String(s).replace(/[:,~]/g,' ').trim();
function nextColor(){ const used=new Set(st.list.map(r=>r.color)); return COLORS.find(c=>!used.has(c)) || COLORS[0]; }
function mk(p){ return {id:p.id||null,name:p.id?label(p):p.name,lat:+p.lat,lon:+p.lon,elev:Math.round(+p.elev),color:nextColor()}; }
// base-depth override (cm) is appended as ~<cm>, e.g. mammoth~120 (clean() strips '~' from names, so it's safe)
function ser(r){ return (r.id ? r.id : [clean(r.name),r.lat,r.lon,r.elev].join(':')) + (r.baseOverride!=null ? '~'+(+r.baseOverride.toFixed(1)) : ''); }
function parseList(s){
  const out=[];
  for(const raw of s.split(',').filter(Boolean)){
    const [part,ov]=raw.split('~');
    let e=null;
    if(part.includes(':')){
      const [n,la,lo,el]=part.split(':');
      if(n && isFinite(la) && isFinite(lo)) e={name:n,lat:+la,lon:+lo,elev:isFinite(el)&&el!==''?+el:0};
    } else e=PRESETS.find(p=>p.id===part);
    if(e && out.length<MAX){ st.list=out; const m=mk(e); if(ov!==undefined&&ov!==''&&isFinite(ov)&&+ov>=0)m.baseOverride=+ov; out.push(m); }
  }
  return out;
}
function save(){
  const q=new URLSearchParams();
  q.set('r',st.list.map(ser).join(','));
  q.set('u',st.units); if(st.src!=='geps')q.set('s',st.src); q.set('d',st.days); if(!st.cum)q.set('c','0');
  try{ history.replaceState(null,'','?'+q.toString()); }catch(e){}
  try{ localStorage.setItem('gepsSki',q.toString()); }catch(e){}
}
function load(){
  let q=new URLSearchParams(location.search);
  if(!q.get('r')){ try{ q=new URLSearchParams(localStorage.getItem('gepsSki')||''); }catch(e){} }
  st.list=[];
  const lst=q.get('r'); if(lst){ const l=parseList(lst); st.list=l; }
  if(!st.list.length){ st.list=[]; DEFAULTS.forEach(id=>st.list.push(mk(PRESETS.find(p=>p.id===id)))); }
  if(['imp','met'].includes(q.get('u')))st.units=q.get('u');
  if(['7','16','35'].includes(q.get('d')))st.days=+q.get('d');
  st.cum=q.get('c')!=='0'; st.src=q.get('s')==='gdps'?'gdps':'geps';
  try{ const t=localStorage.getItem('gepsTheme'); if(['auto','light','dark'].includes(t))st.theme=t; }catch(e){}
  $('units').value=st.units; $('days').value=st.days; $('cum').checked=st.cum; $('src').value=st.src; $('theme').value=st.theme;
}
function applyTheme(){
  if(st.theme==='auto')delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme=st.theme;
}

/* ---------- data ---------- */
function fetchRes(e,days,src){
  const k=[e.lat,e.lon,e.elev,days,src].join(',');
  if(cache.has(k))return cache.get(k);
  const url=(src==='gdps'?'https://api.open-meteo.com/v1/forecast':'https://ensemble-api.open-meteo.com/v1/ensemble')+
    `?latitude=${e.lat}&longitude=${e.lon}&elevation=${e.elev}`+
    `&hourly=temperature_2m,snowfall&models=gem_global&forecast_days=${days}&timezone=auto`;
  const p=fetch(url).then(async r=>{const j=await r.json().catch(()=>({}));
    if(!r.ok||j.error)throw new Error(j.reason||('HTTP '+r.status));
    if(src==='gdps'&&j.hourly)for(const v of ['temperature_2m','snowfall'])if(j.hourly[v]===undefined&&j.hourly[v+'_gem_global']!==undefined)j.hourly[v]=j.hourly[v+'_gem_global'];
    return j;});
  cache.set(k,p); p.catch(()=>cache.delete(k)); return p;
}
async function getData(e){
  if(st.src==='gdps')return fetchRes(e,Math.min(st.days,10),'gdps');   // GDPS runs 10 days
  try{ return await fetchRes(e,st.days,'geps'); }
  catch(err){
    if(st.days>16){ try{ const j=await fetchRes(e,16,'geps'); e.note='fell back to 16 days'; return j; }catch(e2){} }
    throw err;
  }
}
function series(j,v,cum){
  // every 3rd hourly step (00,03,06… local time); Open-Meteo interpolates GEM's native 3-hourly output
  const t=j.hourly.time, idx=[]; t.forEach((_,i)=>{if(i%3===0)idx.push(i);});
  const dates=idx.map(i=>t[i]);
  const keys=Object.keys(j.hourly).filter(k=>k===v||k.startsWith(v+'_member'));
  const members=keys.map(k=>{
    const a=j.hourly[k];
    if(v!=='snowfall')return idx.map(i=>a[i]==null?null:a[i]);
    const c=[]; let run=0,dead=false;
    a.forEach((x,i)=>{ if(x==null)dead=true; if(dead)c[i]=null; else{run+=x;c[i]=run;} });
    return idx.map(i=>c[i]==null?null:(cum?c[i]:c[i]-(i>=3&&c[i-3]!=null?c[i-3]:0)));
  });
  return {dates,members};
}
// Current snow depth (cm) from Open-Meteo's regular forecast API (free, no key). It is a model value
// for the grid cell, not a station reading, so it can be well off in steep terrain.
const baseCache = new Map();
function fetchBase(e){
  const k=[e.lat,e.lon,e.elev].join(',');
  if(baseCache.has(k))return baseCache.get(k);
  const url=`https://api.open-meteo.com/v1/forecast?latitude=${e.lat}&longitude=${e.lon}&elevation=${e.elev}`+
    `&hourly=snow_depth&past_days=1&forecast_days=1&timezone=auto`;
  const p=fetch(url).then(r=>r.json()).then(j=>{
    if(j.error||!j.hourly)return null;
    const t=j.hourly.time, v=j.hourly.snow_depth;
    const now=new Date(Date.now()+(j.utc_offset_seconds||0)*1000).toISOString().slice(0,13)+':00';
    let i=t.indexOf(now); if(i<0)i=t.length-1;
    for(;i>=0;i--){ if(v[i]!=null)return v[i]*100; }   // metres -> cm
    return null;
  }).catch(()=>null);
  baseCache.set(k,p); return p;
}
// Depth per ensemble member: base + cumulative forecast snowfall (no melt or compaction).
function depthSeries(j,base){
  const t=j.hourly.time, idx=[]; t.forEach((_,i)=>{if(i%3===0)idx.push(i);});
  const dates=idx.map(i=>t[i]);
  const sKeys=Object.keys(j.hourly).filter(k=>k==='snowfall'||k.startsWith('snowfall_member'));
  const members=sKeys.map(k=>{
    const s=j.hourly[k];
    const d=[]; let run=base, dead=false;
    s.forEach((x,i)=>{
      if(x==null)dead=true;
      if(dead){d[i]=null;return;}
      run+=x;
      d[i]=run;
    });
    return idx.map(i=>d[i]==null?null:d[i]);
  });
  return {dates,members};
}
function pct(arr,q){
  const a=arr.filter(x=>x!=null).sort((x,y)=>x-y); if(a.length<Math.min(3,arr.length))return null;
  const p=(a.length-1)*q, lo=Math.floor(p), hi=Math.ceil(p);
  return a[lo]+(a[hi]-a[lo])*(p-lo);
}
function stats(d,q,conv){ return d.dates.map((_,i)=>{const x=pct(d.members.map(m=>m[i]),q);return x==null?null:conv(x);}); }

/* ---------- rendering ---------- */
function renderChips(){
  const c=$('chips'); c.innerHTML='';
  const imp=st.units==='imp', sU=imp?'in':'cm', f=x=>imp?x/2.54:x;
  st.list.forEach((r,i)=>{
    const d=document.createElement('div'); d.className='chip';
    const dot=document.createElement('span'); dot.className='dot'; dot.style.background=r.color;
    const n=document.createElement('span'); n.textContent=`${r.name} (${r.elev} m)`;
    const lab=document.createElement('small'); lab.textContent='base';
    const inp=document.createElement('input'); inp.type='number'; inp.step='any'; inp.min='0';
    inp.title=`Current snow depth (${sU}). Prefilled from the model estimate; type the resort's reported base to override.`;
    const cur=r.baseOverride!=null?r.baseOverride:r.baseAuto;
    inp.value=cur!=null?f(cur).toFixed(imp?0:0):'';
    inp.placeholder='…';
    inp.onchange=()=>{ const v=parseFloat(inp.value); r.baseOverride=isFinite(v)&&v>=0?(imp?v*2.54:v):null; save(); if(r.baseOverride==null)renderChips(); draw(); };
    const u=document.createElement('small'); u.textContent=sU;
    const x=document.createElement('button'); x.textContent='×'; x.title='Remove';
    x.onclick=()=>{st.list.splice(i,1);save();renderChips();draw();};
    d.append(dot,n,lab,inp,u,x); c.append(d);
  });
}
function css(n){return getComputedStyle(document.documentElement).getPropertyValue(n).trim();}
function mkChart(id,labels,datasets,yTitle,zero){
  return new Chart($(id),{type:'line',data:{labels,datasets},options:{
    responsive:true,maintainAspectRatio:false,animation:false,
    interaction:{mode:'index',intersect:false},
    plugins:{legend:{display:false},tooltip:{callbacks:{title:i=>new Date(i[0].label).toLocaleString(undefined,{weekday:'short',month:'short',day:'numeric',hour:'numeric'}),label:c=>`${c.dataset.label}: ${c.parsed.y==null?'–':c.parsed.y.toFixed(1)}`}}},
    scales:{
      x:{grid:{color:c=>{const l=labels[c.index];return l&&l.endsWith('T00:00')?css('--grid'):'transparent';}},
        ticks:{color:css('--muted'),autoSkip:false,maxRotation:0,callback(v){
          const l=labels[v]; if(!l||!l.endsWith('T00:00'))return '';
          const step=Math.max(1,Math.ceil(labels.length/8/10)); if(Math.round(v/8)%step)return '';
          return new Date(l).toLocaleDateString(undefined,{month:'short',day:'numeric'});}}},
      y:{beginAtZero:!!zero,grid:{color:css('--grid')},ticks:{color:css('--muted')},title:{display:true,text:yTitle,color:css('--muted')}}
    }}});
}
async function draw(){
  const seq=++renderSeq;
  charts.forEach(c=>c.destroy()); charts=[];
  const imp=st.units==='imp';
  const tU=imp?'°F':'°C', sU=imp?'in':'cm';
  const tConv=x=>imp?x*9/5+32:x, sConv=x=>imp?x/2.54:x;
  const sLabel=st.cum?'accumulated snowfall from today':'snowfall per 3 h';
  const gd=st.src==='gdps', mw=gd?'GDPS':'median';
  [2,4,6].forEach(n=>{ $('t'+n).parentElement.style.display=gd?'none':''; });
  $('t1').textContent=`Temperature – ${mw}, 3-hourly (${tU})`;
  $('t2').textContent=`Temperature – 25th/75th percentile band (${tU})`;
  $('t3').textContent=`Snow – ${mw} ${sLabel} (${sU})`;
  $('t4').textContent=`Snow – 25th/75th percentile band (${sU})`;
  $('t5').textContent=`Snow depth – ${mw}, current + forecast (${sU})`;
  $('t6').textContent=`Snow depth – 25th/75th percentile band (${sU})`;
  if(!st.list.length){$('status').textContent='Add a resort to begin.';return;}
  $('status').textContent='Loading…'; $('status').className='';
  const [res,bases]=await Promise.all([Promise.allSettled(st.list.map(getData)),Promise.all(st.list.map(e=>fetchBase(e)))]);
  if(seq!==renderSeq)return;
  let chipsStale=false;
  st.list.forEach((e,i)=>{ if(e.baseAuto!==bases[i]){e.baseAuto=bases[i];chipsStale=true;} });
  if(chipsStale&&!document.activeElement?.closest?.('.chip'))renderChips();
  const errs=[], ok=[];
  res.forEach((r,i)=>{
    const e=st.list[i];
    if(r.status==='rejected'){errs.push(`${e.name}: ${r.reason.message}`);return;}
    const T=series(r.value,'temperature_2m',false);
    const S=series(r.value,'snowfall',st.cum);
    const base=e.baseOverride!=null?e.baseOverride:(e.baseAuto||0);
    const D=depthSeries(r.value,base);
    ok.push({e,dates:T.dates,
      dMed:stats(D,.5,sConv),dLo:stats(D,.25,sConv),dHi:stats(D,.75,sConv),
      tMed:stats(T,.5,tConv),tLo:stats(T,.25,tConv),tHi:stats(T,.75,tConv),
      sMed:stats(S,.5,sConv),sLo:stats(S,.25,sConv),sHi:stats(S,.75,sConv),n:T.members.length});
  });
  const dates=[...new Set(ok.flatMap(o=>o.dates))].sort();
  const lastIdx=Math.max(-1,...ok.map(o=>{let l=-1;o.tMed.forEach((v,i)=>{if(v!=null)l=i;});return l;}));
  const labels=dates.slice(0,Math.max(lastIdx+1,1));
  const align=(o,arr)=>labels.map(d=>{const i=o.dates.indexOf(d);return i<0?null:arr[i];});
  const line=(o,data,extra={})=>({label:o.e.name,data:align(o,data),borderColor:o.e.color,backgroundColor:o.e.color,borderWidth:2,pointRadius:0,tension:.25,spanGaps:true,...extra});
  const band=(o,lo,hi)=>[
    line(o,lo,{borderWidth:1,borderColor:o.e.color+'aa',label:o.e.name+' P25'}),
    line(o,hi,{borderWidth:1,borderColor:o.e.color+'aa',fill:'-1',backgroundColor:o.e.color+'33',label:o.e.name+' P75'})];
  charts=[
    mkChart('c1',labels,ok.map(o=>line(o,o.tMed)),tU,false),
    mkChart('c3',labels,ok.map(o=>line(o,o.sMed)),sU,true),
    mkChart('c5',labels,ok.map(o=>line(o,o.dMed)),sU,true)];
  if(!gd)charts.push(
    mkChart('c2',labels,ok.flatMap(o=>band(o,o.tLo,o.tHi)),tU,false),
    mkChart('c4',labels,ok.flatMap(o=>band(o,o.sLo,o.sHi)),sU,true),
    mkChart('c6',labels,ok.flatMap(o=>band(o,o.dLo,o.dHi)),sU,true));
  const notes=ok.filter(o=>o.e.note).map(o=>`${o.e.name} ${o.e.note}`);
  if(gd&&st.days>10)notes.push('GDPS is limited to 10 days');
  ok.forEach(o=>{ if(o.e.baseOverride==null&&o.e.baseAuto==null)notes.push(`${o.e.name}: no model snow depth available, depth starts at 0 (type a base in its chip)`); });
  const members=ok.length?(gd?' · GDPS deterministic run':` · ${ok[0].n} ensemble members`):'';
  $('status').className=errs.length?'err':'';
  $('status').textContent=errs.length?('Failed: '+errs.join(' | ')):(`Updated ${new Date().toLocaleTimeString()}${members}`+(notes.length?' · '+notes.join(', '):''));
}

/* ---------- events ---------- */
function addEntry(p){
  if(st.list.length>=MAX){$('status').className='err';$('status').textContent=`Max ${MAX} resorts.`;return;}
  if(st.list.some(r=>r.lat===+p.lat&&r.lon===+p.lon&&r.elev===Math.round(+p.elev)))return;
  st.list.push(mk(p)); save(); renderChips(); draw();
}
$('addBtn').onclick=()=>{
  const v=$('resortIn').value.trim().toLowerCase();
  const p=PRESETS.find(p=>label(p).toLowerCase()===v)||PRESETS.find(p=>label(p).toLowerCase().includes(v));
  if(p&&v){addEntry(p);$('resortIn').value='';}
  else{$('status').className='err';$('status').textContent='No matching resort – use "Add a custom location".';}
};
$('resortIn').addEventListener('keydown',e=>{if(e.key==='Enter')$('addBtn').click();});
$('cAdd').onclick=()=>{
  const n=clean($('cName').value), la=$('cLat').value, lo=$('cLon').value, el=$('cElev').value;
  if(!n||la===''||lo===''){$('status').className='err';$('status').textContent='Custom location needs a name, lat and lon.';return;}
  addEntry({name:n,lat:la,lon:lo,elev:el===''?0:el});
  ['cName','cLat','cLon','cElev'].forEach(i=>$(i).value='');
};
$('src').onchange=e=>{st.src=e.target.value;save();draw();};
$('units').onchange=e=>{st.units=e.target.value;save();renderChips();draw();};
$('theme').onchange=e=>{
  st.theme=e.target.value; try{localStorage.setItem('gepsTheme',st.theme);}catch(err){}
  applyTheme(); draw();
};
$('days').onchange=e=>{st.days=+e.target.value;save();draw();};
$('cum').onchange=e=>{st.cum=e.target.checked;save();draw();};
$('copyBtn').onclick=async()=>{
  try{await navigator.clipboard.writeText(location.href);$('status').className='';$('status').textContent='Link copied.';}
  catch(e){$('status').textContent='Copy the URL from the address bar.';}
};
$('resetBtn').onclick=()=>{
  st.list=[]; DEFAULTS.forEach(id=>st.list.push(mk(PRESETS.find(p=>p.id===id))));
  save();renderChips();draw();
};
matchMedia('(prefers-color-scheme: dark)').addEventListener('change',()=>draw());

$('presets').innerHTML=[...PRESETS].sort((a,b)=>a.name.localeCompare(b.name)).map(p=>`<option value="${label(p)}">`).join('');
load(); applyTheme(); save(); renderChips(); draw();
