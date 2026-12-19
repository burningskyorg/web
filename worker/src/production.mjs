import { createWorker } from './index.mjs';

export default createWorker({
  allowedOrigins: new Set(['https://burningsky.org']),
  canDeliver: (env) => env?.CONTACT_DELIVERY_ENABLED === 'true',
});
