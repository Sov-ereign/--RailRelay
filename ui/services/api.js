const configuredApiOrigin=String(import.meta.env?.VITE_API_BASE_URL||'').trim().replace(/\/$/,'');
export const apiUrl=path=>`${configuredApiOrigin}${path.startsWith('/')?path:`/${path}`}`;
export const apiFetch=(path,options)=>fetch(apiUrl(path),options);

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
