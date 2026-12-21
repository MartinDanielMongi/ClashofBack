import express from 'express';
import {rateLimit} from 'express-rate-limit';
import {analyzeWar,demoWar} from './war.js';

const failure=(status,message,code='CWL_ERROR')=>Object.assign(new Error(message),{status,code});
function orient(war,tag){
 if(war.clan?.tag===tag)return {...war,attacksPerMember:1};
 if(war.opponent?.tag===tag)return {...war,clan:war.opponent,opponent:war.clan,attacksPerMember:1};
 return null;
}
async function mapLimited(items,action,limit=4){
 const results=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
  while(next<items.length){const index=next++;try{results[index]={value:await action(items[index])};}catch(error){results[index]={error};}}
 }));return results;
}
export async function loadCwl(tag,read){
 let group;
 try{group=await read('clans/'+encodeURIComponent(tag)+'/currentwar/leaguegroup');}
 catch(error){if(error.status===404)return {available:false,group:null,rounds:[],currentRound:null,selectionKind:'none',incomplete:false,message:'No hay un grupo CWL disponible para este clan en la API.'};throw error;}
 if(group.state==='notInWar')return {available:false,group:{state:group.state,season:group.season},rounds:[],currentRound:null,selectionKind:'none',incomplete:false,message:'El clan no tiene una liga CWL disponible.'};
 if(!Array.isArray(group.rounds)||!group.clans?.some(clan=>clan.tag===tag))throw failure(502,'La API devolvió un grupo CWL incompleto. Intentá actualizar.');
 const jobs=[];
 const rows=group.rounds.map((round,index)=>{
  const warTags=[...new Set((round.warTags??[]).filter(warTag=>typeof warTag==='string'&&warTag!=='#0'))];
  for(const warTag of warTags)jobs.push({round:index,warTag});
  return {number:index+1,state:warTags.length?'unavailable':'scheduled',warTag:null,data:null,analysis:null};
 });
 if(jobs.length>64||rows.length>15)throw failure(502,'El grupo CWL excede el formato esperado.');
 const responses=await mapLimited(jobs,async job=>({job,war:await read('clanwarleagues/wars/'+encodeURIComponent(job.warTag))}));
 let incomplete=false;
 for(let index=0;index<rows.length;index++){
  const row=rows[index];if(row.state==='scheduled')continue;
  const matches=[],errors=[];
  for(let j=0;j<jobs.length;j++){
   if(jobs[j].round!==index)continue;
   const result=responses[j];if(result.error){errors.push(result.error);continue;}
   const war=result.value.war;
   if(!war.clan?.tag||!war.opponent?.tag){errors.push(failure(502,'Supercell devolvió datos de guerra incompletos.'));continue;}
   const ownWar=orient(war,tag);if(ownWar)matches.push({war:ownWar,warTag:jobs[j].warTag});
  }
  if(matches.length===1){
   const {war,warTag}=matches[0];Object.assign(row,{state:war.state,warTag,data:war,analysis:analyzeWar(war)});
  }else{
   incomplete=true;row.error=errors.length?errors[0].message:'No se pudo identificar el enfrentamiento de este clan en la ronda.';
  }
 }
 // La siguiente preparación puede coexistir con una batalla: siempre priorizar la batalla.
 const active=rows.filter(row=>row.state==='inWar').at(-1);
 const preparation=rows.find(row=>row.state==='preparation');
 const completed=rows.filter(row=>row.state==='warEnded').at(-1);
 const selected=active??preparation??completed;
 return {available:true,group:{state:group.state,season:group.season,totalRounds:rows.length},rounds:rows,currentRound:selected?.number??null,selectionKind:active?'active':preparation?'preparation':completed?'lastCompleted':'none',incomplete,message:incomplete?'No se pudieron resolver todas las rondas. La ronda mostrada es la mejor disponible; reintentá actualizar.':selected?null:'Los enfrentamientos todavía no fueron publicados.'};
}
function demoCwl(tag){
 const base=structuredClone(demoWar);
 base.clan.tag=tag;base.opponent.tag='#QQQ';base.clan.members[0].attacks=base.clan.members[0].attacks.slice(0,1);base.clan.attacks=1;base.clan.stars=3;base.clan.destructionPercentage=33.3;
 const rounds=['warEnded','inWar','preparation'].map((state,index)=>{
  const data={...structuredClone(base),state,attacksPerMember:1};
  if(state==='preparation'){data.clan.members.forEach(member=>delete member.attacks);for(const side of [data.clan,data.opponent]){side.attacks=0;side.stars=0;side.destructionPercentage=0;}}
  return {number:index+1,state,warTag:'#DEMO'+index,data,analysis:analyzeWar(data)};
 });
 rounds.push(...Array.from({length:4},(_,index)=>({number:index+4,state:'scheduled',warTag:null,data:null,analysis:null})));
 return {mode:'demo',available:true,group:{state:'inWar',season:'Ejemplo',totalRounds:7},rounds,currentRound:2,selectionKind:'active',incomplete:false,message:null};
}
export function createCwlRouter({apiFetch=fetch,token=()=>process.env.COC_API_TOKEN,onResult}={}){
 const router=express.Router(),cache=new Map(),pending=new Map();
 async function read(path){
  const existing=cache.get(path);if(existing&&existing.until>Date.now())return existing.data;
  if(pending.has(path))return pending.get(path);
  const task=(async()=>{
   let response;
   try{response=await apiFetch('https://api.clashofclans.com/v1/'+path,{headers:{Authorization:'Bearer '+token()},signal:AbortSignal.timeout(10000)});}catch{throw failure(502,'No se pudo conectar con Supercell para consultar CWL.');}
   if(!response.ok)throw failure(response.status===429?429:response.status===403?403:response.status===404?404:502,({403:'Supercell denegó el acceso a CWL. Revisá el token del servidor, la IP autorizada y la disponibilidad de la liga.',404:'Supercell no tiene disponible este grupo o enfrentamiento CWL.',429:'Demasiadas consultas a Supercell. Esperá un momento antes de actualizar.'})[response.status]??'Supercell no pudo responder la consulta de CWL.');
   let data;try{data=await response.json();}catch{throw failure(502,'La respuesta CWL de Supercell no es válida.');}
   for(const [key,entry]of cache)if(entry.until<Date.now())cache.delete(key);
   if(cache.size>=300)cache.delete(cache.keys().next().value);
   cache.set(path,{data,until:Date.now()+(data.state==='warEnded'?120000:30000)});return data;
  })();
  pending.set(path,task);try{return await task;}finally{pending.delete(path);}
 }
 const cwlLimit=rateLimit({windowMs:60000,limit:30,legacyHeaders:false,message:{error:'Demasiadas consultas de CWL. Intentá en un minuto.'}});
 router.get('/:tag/cwl',cwlLimit,async(req,res)=>{
  res.set('Cache-Control','no-store');
  const tag='#'+req.params.tag.trim().replace(/^#/,'').toUpperCase();
  if(!/^#[0289PYLQGRJCUV]{3,15}$/.test(tag))return res.status(400).json({error:'Ingresá un tag de clan válido.'});
  if(!token())return res.json(demoCwl(tag));
  try{const result={mode:'live',...await loadCwl(tag,read)};try{if(onResult)result.historySaved=await onResult(tag,result);}catch{result.historyWarning='No se pudo guardar la liga en el historial.';}res.json(result);}catch(error){res.status(error.status??502).json({error:error.status?error.message:'No se pudo consultar la liga CWL.',code:error.code??'CWL_ERROR'});}
 });
 return router;
}


