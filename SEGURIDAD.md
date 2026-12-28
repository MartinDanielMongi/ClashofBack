# Seguridad de Dark of Clans

## Antes de publicar

1. Hacé una copia recuperable de la base MySQL de Dark of Clans. La copia anterior a la migración contiene teléfonos y enlaces de Discord legibles. Protegela y limitá quién puede descargarla.
2. En una terminal privada, generá una clave nueva para esta base de producción.

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

3. Guardá el resultado en un gestor de contraseñas y en `DATA_ENCRYPTION_KEY` del **servicio API de Dark of Clans** en Railway. Mantené la misma clave en cada reinicio y cada réplica. No va en Vercel, Git, capturas ni mensajes. Conservá una copia de la clave por separado de los respaldos. Si la base ya estaba cifrada, usá su clave original.
4. Confirmá que `ADMIN_EMAIL` corresponda al correo verificado del dueño, que `APP_ORIGIN` sea el origen HTTPS de la web y que el envío de correo funcione. El primer acceso necesita el buzón de esa dirección. Sin `ADMIN_EMAIL` el panel permanece deshabilitado.
5. Publicá el frontend antes que la API. Evitá que dos versiones del backend escriban datos a la vez durante la migración. Programá una ventana de mantenimiento para el primer arranque y comprobá el estado de la API al terminar.
6. Comprobá el acceso de administrador y la lectura de los contactos y canales existentes. Revisá también la navegación normal por una cuenta común.

## Migración y recuperación

El backend crea tablas adicionales al arrancar. Verifica la clave y migra los contactos y webhooks antiguos a `protected_contacts` y `protected_channels` dentro de una transacción. Cifra cada valor con AES-256-GCM y verifica el dato recuperado antes de quitar la versión en texto plano. Conserva las tablas antiguas para compatibilidad con la importación. Un conflicto interrumpe el arranque y revierte los cambios de esa transacción. La creación de tablas vacías es independiente.

Las contraseñas anteriores siguen siendo válidas. El backend actualiza su hash después de verificar correctamente la contraseña. Las cuentas comunes siguen usando el mismo inicio de sesión.

Si falla la verificación de clave, recuperá la original. No borres la fila de control ni generes otra clave para abrir la misma base. Una clave perdida impide descifrar contactos, webhooks y secretos del autenticador. Para volver a una versión anterior tras migrar, conservá también una copia del estado nuevo y restaurá el respaldo compatible en una base separada. Un backend anterior no entiende las nuevas tablas ni el formato de contraseña v2.

## Mi cuenta de administrador

Al actualizar, las sesiones anteriores del administrador dejan de dar acceso. Volvé a iniciar sesión con tu contraseña. La primera vez, ingresá los ocho dígitos del correo. Escaneá el QR en tu autenticador, guardá los ocho códigos de recuperación y confirmá con el código de seis dígitos. El desafío vence a los diez minutos. El QR se genera en el navegador.

En los siguientes accesos alcanza con la contraseña y el autenticador. Si perdés el dispositivo, elegí **Usar un código de recuperación**. Cada código sirve una sola vez y permite configurar el reemplazo. Al confirmarlo se cierran las otras sesiones y se reemplazan los códigos anteriores. El restablecimiento de contraseña conserva el segundo factor.

En **Estadísticas → Seguridad** podés revisar alertas de las últimas 24 horas, actividad agrupada de siete días y cerrar tus otras sesiones. Los avisos aparecen en el panel al abrirlo o actualizarlo. No se envían por correo. Los eventos se agrupan por tipo en intervalos de 15 minutos, sin IP, contraseñas, teléfonos ni correos. La limpieza se ejecuta con la actividad y conserva unos 30 días.

## Desarrollo

Con MySQL en localhost y fuera de producción, si no se define la variable, el primer arranque genera `backend/.env.security.local`. Git ignora ese archivo. Respaldalo por separado. La base de pruebas usa una clave temporal independiente.

Los límites HTTP se cuentan por IP y por proceso. Hay cupos separados para consultas, imágenes y salud. Tras publicar, verificá que la cadena Vercel y Railway conserve la IP de cada visitante. Si escalás a varias réplicas, considerá un contador compartido.
