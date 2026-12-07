import assert from "node:assert/strict";
import {uploadImageWithProgress} from "../web/upload_transport.js";

// Uploads go through ComfyUI's authenticated fetchApi channel with a FormData
// body. Browsers cannot stream request bodies over HTTP/1.1, so the transport
// must send the FormData whole and report indeterminate progress.

const body = new FormData();
body.append("image", new Blob([new Uint8Array(100)]), "test.png");

function apiStub({status=200, name="test.png"}={}) {
  let calls=0, lastOptions=null;
  return {
    user: "alice",
    get calls(){return calls;},
    get lastOptions(){return lastOptions;},
    async fetchApi(path, options) {
      calls++; lastOptions=options;
      assert.equal(path, "/upload/image");
      assert.equal(options.method, "POST");
      // The body must be the caller's FormData, unmodified: re-encoding it by
      // hand would drop the multipart boundary the server needs.
      assert.equal(options.body, body, "the FormData is passed through untouched");
      return {ok:status>=200&&status<300, status, json:async()=>({name})};
    },
  };
}

// 1. Successful upload keeps the multi-user header and reports processing.
{
  const phases=[];
  const api=apiStub();
  const result=await uploadImageWithProgress(api, body, e=>phases.push(e));
  assert.deepEqual(result, {name:"test.png"});
  assert.equal(api.lastOptions.headers["Comfy-User"], "alice");
  assert.deepEqual(phases.map(p=>p.phase), ["upload", "processing"]);
  assert.equal(api.calls, 1, "no fallback on success");
}

// 2. A 401 triggers one authenticated retry without the custom header.
{
  const phases=[];
  let calls=0;
  const api={
    user:"alice",
    async fetchApi(_path, options){
      calls++;
      return calls===1
        ? {ok:false, status:401, json:async()=>({})}
        : {ok:true, status:200, json:async()=>({name:"fallback.png"})};
    },
  };
  const result=await uploadImageWithProgress(api, body, e=>phases.push(e));
  assert.deepEqual(result, {name:"fallback.png"});
  assert.equal(calls, 2);
  assert.equal(phases.at(-2).phase, "authenticated");
  assert.equal(phases.at(-1).phase, "processing");
}

// 3. Server errors surface with the status code.
await assert.rejects(uploadImageWithProgress(apiStub({status:500}), body), /500/);
await assert.rejects(uploadImageWithProgress(apiStub({status:413}), body), /413/);
console.log("Upload transport: FormData passthrough, multi-user header, auth fallback and server error passed");

// 4. Inactivity timeout: a stalled fetchApi is aborted and reports a timeout.
{
  const api={
    user:"alice",
    fetchApi:(_path,options)=>options.signal.aborted
      ? Promise.reject(new DOMException("Aborted","AbortError"))
      : new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(new DOMException("Aborted","AbortError")),{once:true})),
  };
  await assert.rejects(uploadImageWithProgress(api, body, null, {idleMs:20}), /timed out/);
}

// 5. External cancellation propagates as AbortError.
{
  const api={
    user:"alice",
    fetchApi:(_path,options)=>options.signal.aborted
      ? Promise.reject(new DOMException("Aborted","AbortError"))
      : new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(new DOMException("Aborted","AbortError")),{once:true})),
  };
  const cancel=new AbortController();
  const pending=uploadImageWithProgress(api, body, null, {signal:cancel.signal});
  cancel.abort();
  await assert.rejects(pending, {name:"AbortError"});
}

// 6. The authenticated fallback also has a cancellation deadline.
{
  let fallbackSignal;
  const api={
    user:"alice",
    async fetchApi(_path,options){
      if (options.headers?.["Comfy-User"] !== undefined) {
        return {ok:false, status:403, json:async()=>({})};
      }
      fallbackSignal=options.signal;
      if(options.signal.aborted)return Promise.reject(new DOMException("Aborted","AbortError"));
      return new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(new DOMException("Aborted","AbortError")),{once:true}));
    },
  };
  await assert.rejects(uploadImageWithProgress(api, body, null, {idleMs:20}), /timed out/);
  assert.equal(fallbackSignal.aborted, true, "the authenticated fallback also has a cancellation deadline");
}
console.log("Upload transport: inactivity timeout, cancellation and fallback deadline pass");
