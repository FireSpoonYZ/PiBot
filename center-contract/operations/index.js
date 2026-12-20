import { operations as bots } from './bots.js';
import { operations as capabilities } from './capabilities.js';
import { operations as collaboration } from './collaboration.js';
import { operations as automation } from './automation.js';
import { operations as center } from './center-admin.js';
import { operations as observability } from './observability.js';
import { operations as messages } from './dispatch.js';
import { operations as phone, expressOperations as express, locationOperations as location } from './phone.js';
import { operations as amap, taxiOperations as taxi } from './amap.js';
import { operations as mijia } from './mijia.js';
import { operations as files, policyOperations as filePolicy } from './files.js';

export const operationCatalog = Object.freeze(Object.entries({
  bots,
  capabilities,
  collaboration,
  automation,
  center: [...center, ...observability],
  messages,
  phone,
  express,
  location,
  amap,
  taxi,
  mijia,
  files,
  'file-policy': filePolicy,
}).flatMap(([domain, definitions]) => definitions.map((operation) => Object.freeze({
  ...operation, domain, scope: `pibot:${domain}:${operation.readOnly ? 'read' : 'write'}`,
}))));

export function operationEnabled(domain, connectorTools) {
  return !['amap', 'taxi', 'mijia'].includes(domain) || connectorTools?.[domain] === true;
}

export const operationScopes = Object.freeze([
  ...new Set(operationCatalog.filter(operation => operation.audiences.includes('oauth')).map(operation => operation.scope)),
]);
