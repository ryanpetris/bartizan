import { domainToASCII } from 'node:url';
import { join } from 'node:path';

export const sshHost = (host: string) => /[^\x00-\x7f]/.test(host) ? domainToASCII(host) : host;
export const coreBinary = join(__dirname.includes('app.asar') ? process.resourcesPath : join(__dirname, '../../backend/target/debug'), 'bartizan-core');
