// Vercel serves the React app, while the live API is deployed separately to
// API Gateway. Without this production fallback, /api/* is rewritten to
// index.html and callers fail while trying to parse HTML as JSON.
const productionApiOrigin='https://5dqv2x5ezb.execute-api.ap-south-1.amazonaws.com';
const configuredApiOrigin=String(
 import.meta.env?.VITE_API_BASE_URL||(import.meta.env?.PROD?productionApiOrigin:'')
).trim().replace(/\/$/,'');
export const apiUrl=path=>`${configuredApiOrigin}${path.startsWith('/')?path:`/${path}`}`;
export async function apiFetch(path,options){
 const response=await fetch(apiUrl(path),options);
 const contentType=response.headers.get('content-type')||'';
 if(!contentType.toLowerCase().includes('application/json')){
  throw new Error('The RailRelay API returned a webpage instead of train data. Check the API base URL and deployment settings.');
 }
 return response;
}

export function apiErrorMessage(body = {}, status = 0) {
 const nested = body?.error && typeof body.error === 'object' ? body.error : null;
 const code = body?.code || body?.details?.code || nested?.code;
 if (status === 401 || code === 'UNAUTHORIZED') return 'RailRadar API key is missing or invalid. Check RAILRADAR_API_KEY on the backend.';
 if (status === 403 || code === 'FORBIDDEN') return 'RailRadar access is forbidden. Check that the API key and subscription are active.';
 if (status === 404 || code === 'TRAIN_NOT_FOUND') return 'RailRadar could not find this train number.';
 if (status === 429 || code === 'TOO_MANY_REQUESTS') return 'RailRadar rate limit or monthly quota reached. Try again after the limit resets.';
 if (status === 504 || code === 'NETWORK_TIMEOUT') return 'RailRadar request timed out. Try again shortly.';
 return (typeof body?.error === 'string' ? body.error : nested?.message) || body?.message || `Rail data request failed${status ? ` (${status})` : ''}.`;
}
