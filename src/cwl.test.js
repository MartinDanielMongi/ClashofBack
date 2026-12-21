import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {loadCwl,createCwlRouter} from './cwl.js';

const tag='#PPP';
function war(state='inWar',{away=false}={}){
 const own={tag,name:'Mi clan',stars:3,destructionPercentage:50,attacks:1,members:[{tag:'#PYP',name:'Atacante',mapPosition:1,attacks:[{order:2,defenderTag:'#QQY',stars:3,destructionPercentage:100}]},{tag:'#PYY',name:'Pendiente',mapPosition:2}]};
 const opponent={tag:'#QQQ',name:'Rival',stars:2,destructionPercentage:40,attacks:1,members:[{tag:'#QQY',name:'Defensor rival',mapPosition:1,attacks:[{order:1,defenderTag:'#PYY',stars:2,destructionPercentage:80}]}]};
 return {state,teamSize:2,clan:away?opponent:own,opponent:away?own:opponent};
}
function fixture(states,options={}){
 const group={state:options.groupState??'inWar',season:'2026-12',clans:[{tag,members:[{tag:'#PYP'},{tag:'#PYY'},{tag:'#RESERVE'}]}],rounds:states.map((state,index)=>({warTags:state?['#UNRELATED'+index,'#WAR'+index]:['#0']}))};
 const calls=[];
 async function read(path){
  calls.push(path);if(path.endsWith('/leaguegroup'))return structuredClone(group);
  const id=decodeURIComponent(path.split('/').at(-1));
  if(id.startsWith('#UNRELATED'))return {state:'inWar',clan:{tag:'#AAA'},opponent:{tag:'#BBB'}};
  const index=Number(id.replace('#WAR',''));
  if(options.fail===index)throw Object.assign(new Error('Error de ronda'),{status:503});
  return war(states[index],{away:options.away});
 }
 return {group,calls,read};
}

test('CWL prioriza batalla actual sobre la siguiente preparación y omite #0',async()=>{
 const f=fixture(['warEnded','inWar','preparation',null,null,null,null]);const result=await loadCwl(tag,f.read);
 assert.equal(result.currentRound,2);assert.equal(result.selectionKind,'active');assert.equal(result.rounds[2].state,'preparation');assert.equal(result.rounds[3].state,'scheduled');assert.equal(f.calls.some(path=>path.endsWith('%230')),false);assert.equal(result.incomplete,false);
});
test('CWL orienta al clan solicitado aunque venga como oponente y cuenta un ataque',async()=>{
 const f=fixture(['inWar'],{away:true});const result=await loadCwl(tag,f.read);const row=result.rounds[0];
 assert.equal(row.data.clan.tag,tag);assert.equal(row.data.clan.stars,3);assert.equal(row.data.attacksPerMember,1);assert.equal(row.analysis.attacksPerMember,1);assert.equal(row.analysis.attacks.length,1);assert.equal(row.analysis.attacks[0].attackerName,'Atacante');assert.equal(row.analysis.attacks[0].defenderName,'Defensor rival');assert.equal(row.analysis.unusedAttacks,1);assert.equal(row.analysis.notAttacked[0].name,'Pendiente');assert.equal(row.analysis.pending.length,1);assert.equal(row.analysis.members.some(member=>member.tag==='#RESERVE'),false);
});
test('CWL en preparación selecciona la primera ronda próxima',async()=>{
 const result=await loadCwl(tag,fixture(['preparation',null,null]).read);assert.equal(result.currentRound,1);assert.equal(result.selectionKind,'preparation');
});
test('liga terminada muestra la última ronda como finalizada',async()=>{
 const result=await loadCwl(tag,fixture(['warEnded','warEnded'],{groupState:'ended'}).read);assert.equal(result.currentRound,2);assert.equal(result.selectionKind,'lastCompleted');assert.equal(result.group.state,'ended');
});
test('grupo con rondas sin publicar no inventa una guerra ni ataques pendientes',async()=>{
 const f=fixture([null,null,null],{groupState:'preparation'});const result=await loadCwl(tag,f.read);assert.equal(result.currentRound,null);assert.equal(result.selectionKind,'none');assert.equal(f.calls.length,1);assert.ok(result.rounds.every(row=>row.analysis===null));
});
test('un grupo inexistente se distingue de un error de credenciales o de límite',async()=>{
 const missing=await loadCwl(tag,async()=>{throw Object.assign(new Error(),{status:404});});assert.equal(missing.available,false);assert.deepEqual(missing.rounds,[]);
 for(const status of [403,429,502])await assert.rejects(loadCwl(tag,async()=>{throw Object.assign(new Error('No disponible'),{status});}),error=>error.status===status);
});
test('fallos de una ronda no se confunden con cero ataques ni ocultan otras rondas',async()=>{
 const f=fixture(['warEnded','inWar'],{fail:1});const result=await loadCwl(tag,f.read);assert.equal(result.incomplete,true);assert.equal(result.rounds[1].state,'unavailable');assert.equal(result.rounds[1].analysis,null);assert.match(result.rounds[1].error,/Error/);assert.equal(result.currentRound,1);
});
test('no atribuye una guerra de otros clanes al clan solicitado',async()=>{
 const f=fixture(['inWar']);const result=await loadCwl(tag,async path=>path.endsWith('/leaguegroup')?f.group:{state:'inWar',clan:{tag:'#AAA'},opponent:{tag:'#BBB'}});assert.equal(result.currentRound,null);assert.equal(result.incomplete,true);assert.equal(result.rounds[0].analysis,null);
});
test('las consultas simultáneas de guerras se limitan a cuatro',async()=>{
 const f=fixture(['warEnded','warEnded','inWar','preparation']);let active=0,peak=0;
 await loadCwl(tag,async path=>{if(path.endsWith('/leaguegroup'))return f.read(path);active++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));try{return await f.read(path);}finally{active--;}});assert.ok(peak<=4);assert.ok(peak>1);
});

async function httpFixture(t,options){
 const app=express();app.use('/api/clans',createCwlRouter(options));const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 return async(tagValue=tag)=>{const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/clans/'+encodeURIComponent(tagValue)+'/cwl');return {status:response.status,body:await response.json()};};
}
test('endpoint CWL devuelve datos reales, cachea consultas y codifica los tags',async t=>{
 const f=fixture(['inWar']);let requests=0;const get=await httpFixture(t,{token:()=> 'server-test-key',apiFetch:async(url,options)=>{requests++;assert.equal(options.headers.Authorization,'Bearer server-test-key');assert.ok(options.signal);const data=await f.read(url.replace('https://api.clashofclans.com/v1/',''));return {ok:true,json:async()=>data};}});
 const [a,b]=await Promise.all([get(),get()]);assert.equal(a.status,200);assert.deepEqual(a,b);assert.equal(a.body.mode,'live');assert.equal(a.body.currentRound,1);const before=requests;await get();assert.equal(requests,before);assert.equal(requests,3);assert.ok(f.calls.includes('clans/%23PPP/currentwar/leaguegroup'));
});
test('endpoint no simula una liga cuando la API devuelve 403',async t=>{
 const get=await httpFixture(t,{token:()=> 'test',apiFetch:async()=>({ok:false,status:403})});const result=await get();assert.equal(result.status,403);assert.equal(result.body.mode,undefined);assert.match(result.body.error,/token/);
});
test('modo demo y validación del tag son explícitos',async t=>{
 const get=await httpFixture(t,{token:()=>''});const result=await get();assert.equal(result.body.mode,'demo');assert.equal(result.body.currentRound,2);assert.equal(result.body.rounds[1].analysis.attacksPerMember,1);assert.equal((await get('INVALID!')).status,400);
});
