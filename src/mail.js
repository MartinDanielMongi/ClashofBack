import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import nodemailer from 'nodemailer';

const escapeHtml=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function mailFailure(code,status){return Object.assign(new Error('No se pudo enviar el correo. Intentá reenviarlo más tarde.'),{code,status:503,providerStatus:status});}
export function createMailer({env=process.env,mailFetch=fetch,transportFactory=nodemailer.createTransport,outbox='data/outbox'}={}){
 const provider=env.MAIL_PROVIDER||(env.RESEND_API_KEY?'resend':env.SMTP_HOST?'smtp':'resend');
 function config(){
  if(provider==='outbox'){if(env.NODE_ENV==='production')throw mailFailure('OUTBOX_DISABLED');return;}
  if(!env.MAIL_FROM||/[\r\n]/.test(env.MAIL_FROM))throw mailFailure('MAIL_FROM_MISSING');
  if(provider==='resend'){if(!env.RESEND_API_KEY)throw mailFailure('RESEND_KEY_MISSING');return;}
  if(provider==='smtp'){if(!env.SMTP_HOST||!env.SMTP_USER||!env.SMTP_PASS||![465,587].includes(Number(env.SMTP_PORT||587)))throw mailFailure('SMTP_CONFIG_INVALID');return;}
  throw mailFailure('MAIL_PROVIDER_INVALID');
 }
 async function deliver({to,subject,text,html,idempotencyKey}){
  config();
  if(provider==='outbox'){
   await mkdir(outbox,{recursive:true});await writeFile(join(outbox,randomUUID()+'.txt'),`Para: ${to}\nAsunto: ${subject}\n\n${text}`,{mode:0o600});return {delivery:'outbox'};
  }
  if(provider==='resend'){
   let response;try{response=await mailFetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':idempotencyKey??randomUUID()},body:JSON.stringify({from:env.MAIL_FROM,to:[to],subject,text,html}),signal:AbortSignal.timeout(15000)})}catch{throw mailFailure('RESEND_CONNECTION_FAILED');}
   // No registrar la respuesta cruda: puede contener direcciones o enlaces sensibles.
   if(!response.ok)throw mailFailure('RESEND_REJECTED',response.status);
   const result=await response.json().catch(()=>({}));if(!result.id)throw mailFailure('RESEND_RESPONSE_INVALID');return {delivery:'sent',id:result.id};
  }
  const port=Number(env.SMTP_PORT||587);
  const transport=transportFactory({host:env.SMTP_HOST,port,secure:port===465,requireTLS:port!==465,auth:{user:env.SMTP_USER,pass:env.SMTP_PASS},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000,disableFileAccess:true,disableUrlAccess:true});
  try{const result=await transport.sendMail({from:env.MAIL_FROM,to,subject,text,html});if(!result.accepted?.length)throw mailFailure('SMTP_REJECTED');return {delivery:'sent',id:result.messageId};}catch{throw mailFailure('SMTP_SEND_FAILED');}finally{transport.close?.();}
 }
 async function sendAccountEmail(email,url,purpose='verification'){
  const reset=purpose==='reset';const subject=reset?'Recuperá tu contraseña de Dark of Clans':'Verificá tu correo en Dark of Clans';
  const intro=reset?'Recibimos un pedido para cambiar tu contraseña.':'Confirmá tu correo para vincular tu aldea y acceder a tu panel.';
  const expiry=reset?'20 minutos':'una hora';const action=reset?'Crear nueva contraseña':'Verificar correo';
  return deliver({to:email,subject,text:`${intro}\n\n${action}:\n${url}\n\nEl enlace vence en ${expiry} y se puede usar una sola vez. Si no lo solicitaste, ignorá este mensaje.`,html:`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#202737"><h1>${subject}</h1><p>${intro}</p><p style="margin:28px 0"><a href="${escapeHtml(url)}" style="background:#e6b75f;color:#211b10;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${action}</a></p><p>El enlace vence en ${expiry} y se puede usar una sola vez. Si no lo solicitaste, ignorá este mensaje.</p></div>`});
 }
 return {provider,config,deliver,sendAccountEmail};
}
