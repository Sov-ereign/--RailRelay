const configuredApiOrigin=String(import.meta.env?.VITE_API_BASE_URL||'').trim().replace(/\/$/,'');
export const apiUrl=path=>`${configuredApiOrigin}${path.startsWith('/')?path:`/${path}`}`;
export const apiFetch=(path,options)=>fetch(apiUrl(path),options);
