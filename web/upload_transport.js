import { T } from "./i18n.js";

// Upload through ComfyUI's authenticated frontend API, the same channel the
// comparison downloads use. The multipart body is handed to the browser as a
// FormData: it sets the boundary header itself, and the request works over the
// HTTP/1.1 the ComfyUI server actually serves. Streaming request bodies are
// not used because browsers require HTTP/2/HTTP/3 for them, so progress here is
// indeterminate rather than a fabricated percentage.
export async function uploadImageWithProgress(api, body, onProgress, {signal,idleMs=60000}={}) {
    const controller=new AbortController();let timer,timedOut=false;
    const abort=()=>controller.abort();
    const reset=(ms=idleMs)=>{clearTimeout(timer);timer=setTimeout(()=>{timedOut=true;controller.abort();},ms);};
    if(signal?.aborted)controller.abort();else signal?.addEventListener('abort',abort,{once:true});
    try {
        controller.signal.throwIfAborted();reset();
        onProgress?.({phase: "upload"});
        const headers = {};
        if (api.user) headers["Comfy-User"] = api.user;
        const response = await api.fetchApi("/upload/image", {
            method: "POST", body, headers, signal: controller.signal,
        });
        // Some cloud frontends reject the first attempt before their session is
        // attached. Retry once through the same authenticated API.
        if (response.status === 401 || response.status === 403) {
            onProgress?.({phase: "authenticated"});
            reset(idleMs*5);
            const fallback = await api.fetchApi("/upload/image", {method: "POST", body, signal:controller.signal});
            if (!fallback.ok) throw new Error(`${T("Upload failed")} (${fallback.status})`);
            onProgress?.({phase: "processing"});
            return await fallback.json();
        }
        if (!response.ok) throw new Error(`${T("Upload failed")} (${response.status})`);
        onProgress?.({phase: "processing"});
        return await response.json();
    } catch(error) {
        if(timedOut)throw Error(T('Image upload timed out; check the connection and try again'));
        throw error;
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);controller.abort();}
}