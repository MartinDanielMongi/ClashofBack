import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMailer} from './mail.js';

test('Resend envía correos con HTML y texto mediante API HTTP',async()=>{
 const calls=[];const mailer=createMailer({env:{MAIL_PROVIDER:'resend',RESEND_API_KEY:'test-key',MAIL_FROM:'Dark of Clans <test@example.com>'},mailFetch:async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({id:'test-message-id'})};}});
 const result=await mailer.sendAccountEmail('player@example.com','https://example.com/#resetPassword=token','reset');
 assert.equal(result.delivery,'sent');assert.equal(calls[0].url,'https://api.resend.com/emails');assert.equal(calls[0].options.headers.Authorization,'Bearer test-key');assert.ok(calls[0].options.headers['Idempotency-Key']);assert.ok(calls[0].options.signal);
 const body=JSON.parse(calls[0].options.body);assert.deepEqual(body.to,['player@example.com']);assert.match(body.subject,/Dark of Clans/);assert.match(body.text,/20 minutos/);assert.match(body.html,/Crear nueva contraseña/);
 await mailer.sendAccountEmail('player@example.com','https://example.com/#verifyEmail=token');assert.match(JSON.parse(calls[1].options.body).text,/una hora/);
});
test('fallos de Resend no exponen la respuesta cruda ni aparentan un envío exitoso',async()=>{
 const mailer=createMailer({env:{RESEND_API_KEY:'secret-key',MAIL_FROM:'test@example.com'},mailFetch:async()=>({ok:false,status:403,text:async()=>{throw Error('No leer datos sensibles');}})});
 await assert.rejects(mailer.sendAccountEmail('test@example.com','https://example.com'),e=>e.code==='RESEND_REJECTED'&&e.providerStatus===403&&!e.message.includes('secret-key'));
});
test('configuración incompleta no activa silenciosamente el buzón local',()=>{
 assert.throws(()=>createMailer({env:{MAIL_FROM:'test@example.com'}}).config(),e=>e.code==='RESEND_KEY_MISSING');
 assert.throws(()=>createMailer({env:{MAIL_PROVIDER:'outbox',NODE_ENV:'production'}}).config(),e=>e.code==='OUTBOX_DISABLED');
});
test('SMTP opcional exige TLS y credenciales',async()=>{
 let options;const mailer=createMailer({env:{MAIL_PROVIDER:'smtp',MAIL_FROM:'test@example.com',SMTP_HOST:'smtp.example.com',SMTP_USER:'test',SMTP_PASS:'test'},transportFactory:config=>{options=config;return {sendMail:async()=>({accepted:['player@example.com'],messageId:'id'}),close(){}};}});
 await mailer.sendAccountEmail('player@example.com','https://example.com');assert.equal(options.requireTLS,true);assert.equal(options.port,587);assert.equal(options.secure,false);
});
