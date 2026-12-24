import {T} from './i18n.js';
// Execution notifications are an optimization, not the sole delivery channel.
// Poll only IDs queued by this browser; never guess from another workflow's
// latest history entry or from a coincidentally matching node ID.
import {executionNode,graphNodeEntries} from './workspace_flow.js';

// ComfyUI only writes a history entry when a task has ended (success, error or
// interrupt). A task that is in neither the queue nor the history is gone: it
// was cancelled, deleted, evicted or lost with a server restart. Such a task
// must settle instead of being polled forever.
export class ResultRecovery {
    constructor({fetchApi,getGraph,onOutput,onPending=()=>{},onTerminal=()=>{},onDiscard=()=>{},interval=2500}) {
        Object.assign(this,{fetchApi,getGraph,onOutput,onPending,onTerminal,onDiscard,interval});
        this.pending=new Map();this.delivered=new Set();this.controllers=new Set();
    }
    track(graph,promptId,nodeId) {
        const node=executionNode(graph,nodeId),key=`${promptId}:${nodeId}`;
        if(this.destroyed || !promptId || node?.type!=='AdachiImageCompare' || this.delivered.has(key) || this.pending.has(key))return;
        this.pending.set(key,{graph,node,promptId,nodeId:String(nodeId),key});
        this.onPending(node);this.schedule(0);
    }
    schedule(ms=this.interval) {clearTimeout(this.timer);if(!this.destroyed && this.pending.size)this.timer=setTimeout(()=>this.recover(),ms);}
    discard(record){if(this.pending.delete(record.key))this.onDiscard(record.node);}

    // Returns `undefined` when the request failed (the task stays pending for
    // the next round), `null` when the task has no history entry yet, or the
    // entry itself when ComfyUI has finished it.
    async history(promptId, controller) {
        const timer=setTimeout(()=>controller.abort(),15000);
        this.controllers.add(controller);
        try {
            const response=await this.fetchApi(`/history/${encodeURIComponent(promptId)}`,{cache:'no-store',signal:controller.signal});
            if(!response.ok)return undefined;
            return (await response.json())[promptId] || null;
        } catch { return undefined; }
        finally {clearTimeout(timer);this.controllers.delete(controller);controller.abort();}
    }

    // Returns the prompt IDs still known to the server's queue, or `undefined`
    // when the queue could not be read (never mistake a failed read for an
    // empty queue).
    async queuedPromptIds(controller) {
        const timer=setTimeout(()=>controller.abort(),15000);
        this.controllers.add(controller);
        try {
            const response=await this.fetchApi('/queue',{cache:'no-store',signal:controller.signal});
            if(!response.ok)return undefined;
            const data=await response.json(),active=new Set();
            for(const list of [data.queue_running,data.queue_pending]) {
                for(const item of list||[]) {
                    if(Array.isArray(item) && item.length>1 && typeof item[1]==='string')active.add(item[1]);
                }
            }
            return active;
        } catch { return undefined; }
        finally {clearTimeout(timer);this.controllers.delete(controller);controller.abort();}
    }

    // Deliver an entry that is known to be terminal, or report its stop.
    async settle(records, entry, promptId) {
        for(const r of records) {
            if(this.destroyed || !this.pending.has(r.key))continue;
            if(r.graph!==this.getGraph() || executionNode(r.graph,r.nodeId)!==r.node){this.discard(r);continue;}
            const output=entry.outputs?.[r.nodeId];
            if(output?.adachi_originals?.length && output?.adachi_results?.length) {
                await this.onOutput(r.node,output,promptId,entry);
                this.pending.delete(r.key);this.delivered.add(r.key);
            } else {
                this.pending.delete(r.key);this.onTerminal(r.node,entry,promptId);
            }
        }
    }

    async recover() {
        if(this.destroyed || this.busy)return;this.busy=true;clearTimeout(this.timer);
        const groups=new Map();
        for(const record of this.pending.values()) {
            if(record.graph!==this.getGraph() || executionNode(record.graph,record.nodeId)!==record.node){this.discard(record);continue;}
            const records=groups.get(record.promptId)||[];records.push(record);groups.set(record.promptId,records);
        }
        try {
            const unresolved=[];
            for(const [promptId,records] of groups) {
                if(this.destroyed)break;
                const entry=await this.history(promptId,new AbortController());
                if(entry===undefined)continue;
                if(entry===null){unresolved.push([promptId,records]);continue;}
                await this.settle(records,entry,promptId);
            }
            if(unresolved.length && !this.destroyed) {
                const active=await this.queuedPromptIds(new AbortController());
                if(active) {
                    const absent=unresolved.filter(([promptId])=>!active.has(promptId));
                    const lost=[];
                    for(const [promptId,records] of absent) {
                        if(this.destroyed)break;
                        // Re-read history once: the task may have finished in
                        // the gap between the history and queue reads, which
                        // would otherwise look exactly like a deleted task.
                        const entry=await this.history(promptId,new AbortController());
                        if(entry===undefined)continue;
                        if(entry===null)lost.push([promptId,records]);
                        else await this.settle(records,entry,promptId);
                    }
                    for(const [promptId,records] of lost) {
                        for(const r of records) {
                            if(this.destroyed || !this.pending.has(r.key))continue;
                            if(r.graph!==this.getGraph() || executionNode(r.graph,r.nodeId)!==r.node){this.discard(r);continue;}
                            this.pending.delete(r.key);
                            this.onTerminal(r.node,{outputs:{},status:{completed:false,status_str:'error',vanished:true}},promptId);
                        }
                    }
                }
            }
        } finally {
            while(this.delivered.size>256)this.delivered.delete(this.delivered.values().next().value);
            this.busy=false;this.schedule();
        }
    }
    destroy(){this.destroyed=true;clearTimeout(this.timer);for(const controller of this.controllers)controller.abort();for(const record of this.pending.values())this.discard(record);this.delivered.clear();}
}

const installed=new WeakMap();
export function installComparisonRecovery(api,getGraph) {
    if(installed.has(api))return installed.get(api);
    const recovery=new ResultRecovery({fetchApi:(...args)=>api.fetchApi(...args),getGraph,
        onDiscard:node=>{const view=node.adachiCompare;if(view){view.pendingOutputs=Math.max(0,(view.pendingOutputs||0)-1);view.updateButton();if(!view.pendingOutputs&&!view.loadingActive)view.progressBox.hidden=true;}},
        onPending:node=>{const view=node.adachiCompare;if(view){view.pendingOutputs=(view.pendingOutputs||0)+1;view.updateButton();view.loading(view.options.waitingText||T("Waiting for the generated image…"));}},
        onOutput(node,output,promptId,entry){
            const view=node.adachiCompare;
            if(view)view.pendingOutputs=Math.max(0,(view.pendingOutputs||0)-1);
            const known=new Set((node.properties.adachi_compare?.results||[]).map(ref=>JSON.stringify([ref.type,ref.subfolder,ref.filename])));
            if(output.adachi_results.some(ref=>!known.has(JSON.stringify([ref.type,ref.subfolder,ref.filename]))))node.onExecuted?.(output);
            else if(view?.ready)view.progressBox.hidden=!(view.pendingOutputs>0);
            // A result recovered by polling does not run the queued watcher's
            // close-out (pendingOutputs is already zero). Make sure the loading
            // box is cleared when the recovered pair is showing.
            if(view && view.ready && !view.loadingActive && !(view.pendingOutputs>0))view.progressBox.hidden=true;
            view?.updateButton();
            document.dispatchEvent(new CustomEvent('adachi-result-recovered',{detail:{node,promptId,entry}}));
        },
        onTerminal(node,entry,promptId){
            const view=node.adachiCompare;
            if(view){
                view.pendingOutputs=Math.max(0,(view.pendingOutputs||0)-1);
                view.updateButton();view.progressBox.hidden=!(view.pendingOutputs>0);
                const status=entry?.status||{};
                const vanished=status.vanished===true;
                const stopped=status.completed!==true && status.status_str==='error';
                view.status(vanished
                    ? T("The generation task is no longer in the ComfyUI queue or history; run the workflow again")
                    : stopped
                        ? T("Generation stopped before a result was produced; run the workflow again")
                        : view.options.failedText||T("Generation failed; check the ComfyUI task history"),true);
            }
            document.dispatchEvent(new CustomEvent('adachi-result-recovered',{detail:{node,promptId,entry}}));
        },
    });
    const queued=api.queuePrompt;
    api.queuePrompt=async function(...args) {
        const graph=getGraph(),nodes=Object.entries(args[1]?.output||{}).filter(([,n])=>n.class_type==='AdachiImageCompare').map(([id])=>id);
        const result=await queued.apply(this,args);
        for(const id of nodes)recovery.track(graph,result.prompt_id,id);
        return result;
    };
    const wake=()=>{
        recovery.schedule(0);
        for(const {node} of graphNodeEntries(getGraph())) {
            const view=node.adachiCompare;
            if(view && !view.ready && !view.loadingActive && view.results.length)view.loadSelected();
        }
    };
    for(const event of ['reconnected','execution_success','execution_error','execution_interrupted'])api.addEventListener(event,()=>recovery.schedule(0));
    api.addEventListener('reconnected',wake);window.addEventListener('online',wake);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)wake();});
    installed.set(api,recovery);return recovery;
}
