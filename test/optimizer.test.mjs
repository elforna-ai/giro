import { optimize, evaluate } from '../js/optimizer.js';
import assert from 'node:assert/strict';
function rng(s){return()=>{s=(s*16807)%2147483647;return s/2147483647}}
const r=rng(7), N=110;
const pts=[[45.67,11.93]]; for(let i=0;i<N;i++) pts.push([45.62+r()*0.12,11.85+r()*0.2]); pts.push(pts[0]);
const hav=(a,b)=>{const R=6371e3,t=Math.PI/180,dl=(b[0]-a[0])*t,dn=(b[1]-a[1])*t,x=Math.sin(dl/2)**2+Math.cos(a[0]*t)*Math.cos(b[0]*t)*Math.sin(dn/2)**2;return 2*R*Math.asin(Math.sqrt(x))};
const dur=pts.map(a=>pts.map(b=>hav(a,b)*1.4/11));
const start=8*3600;
// senza finestre
let stops=Array.from({length:N},()=>({service:120}));
let t0=Date.now(); let res=optimize({dur,stops,startTime:start,timeLimitMs:2000});
console.log('no TW: total min',(res.total/60).toFixed(0),'iters',res.iterations,'ms',Date.now()-t0);
const ident=evaluate(Array.from({length:N},(_,i)=>i+1),{dur,stops:stops.map(s=>({...s,from:-Infinity,to:Infinity,pref:1})),startTime:start,endNode:N+1});
console.log('ordine casuale min',(ident.total/60).toFixed(0));
assert.equal(new Set(res.order).size,N);
// con finestre: 15 fermate entro le 10, 10 fermate 14-16, 2 prime, 2 ultime
stops=stops.map((s,i)=>({...s, ...(i<10?{to:11*3600}:i<25?{from:14*3600,to:16*3600}:{}), pref: i===30||i===31?0:(i===40||i===41?2:1)}));
res=optimize({dur,stops,startTime:start,timeLimitMs:2000});
console.log('TW: total min',(res.total/60).toFixed(0),'late s',res.late,'wait min',(res.wait/60).toFixed(0));
const pos=i=>res.order.indexOf(i);
assert.ok(pos(30)<2&&pos(31)<2,'prime'); assert.ok(pos(40)>=N-2&&pos(41)>=N-2,'ultime');
assert.equal(res.late,0);
console.log('OK');
