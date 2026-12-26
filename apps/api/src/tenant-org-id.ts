import { SYSTEM_CALLBACK_REGISTRY_ORG_ID } from './agent-callbacks.js';

export const isTenantOrgId = (orgId: string): boolean =>
  /^[A-Za-z0-9_-]{1,128}$/.test(orgId) && orgId !== SYSTEM_CALLBACK_REGISTRY_ORG_ID;
