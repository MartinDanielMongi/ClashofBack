import { isIPv4 } from 'node:net';

let lastDeniedIp;

export async function supercellDenial(response) {
  const denial = await response.json().catch(() => null);
  if (denial?.reason !== 'accessDenied.invalidIp')
    return 'Supercell rechazó el acceso del servidor a la API. El administrador debe revisar la clave del servidor.';

  // No registrar la respuesta completa ni exponer la IP al navegador.
  const ip = typeof denial.message === 'string'
    ? denial.message.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0]
    : undefined;
  if (isIPv4(ip) && ip !== lastDeniedIp) {
    lastDeniedIp = ip;
    console.warn('Supercell: IP de salida no autorizada:', ip);
  }
  return 'Supercell no autorizó la IP de salida del servidor. El administrador de la web debe actualizarla.';
}
