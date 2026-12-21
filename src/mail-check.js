import {createMailer} from './mail.js';
const args=process.argv.slice(2),to=args[args.indexOf('--to')+1];
if(!args.includes('--to')||!to||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)){console.error('Uso: npm run mail:test -- --to tu-email@example.com');process.exitCode=1;}
else{
 try{
  const mailer=createMailer();mailer.config();
  if(mailer.provider==='outbox')throw Object.assign(new Error(),{code:'OUTBOX_IS_NOT_REAL_EMAIL'});
  const result=await mailer.deliver({to,subject:'Prueba de correo de Dark of Clans',text:'El envío de correos de Dark of Clans está configurado. Este es un mensaje de prueba solicitado por vos; no modifica tu cuenta ni tu contraseña.',html:'<h1>Dark of Clans</h1><p>El envío de correos está configurado. Este es un mensaje de prueba solicitado por vos; no modifica tu cuenta ni tu contraseña.</p>'});
  console.log(JSON.stringify({provider:mailer.provider,accepted:true,id:result.id}));
 }catch(e){console.error(JSON.stringify({accepted:false,code:e.code||'MAIL_ERROR',providerStatus:e.providerStatus}));process.exitCode=1;}
}
