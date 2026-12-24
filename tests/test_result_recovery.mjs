import assert from 'node:assert/strict';
import {ResultRecovery} from '../web/result_recovery.js';
const node={id:3,type:'AdachiImageCompare'},graph={getNodeById:id=>String(id)==='3'?node:null};
let active=graph,calls=0,fail=true,output=[],terminal=[];
const entry={status:{completed:true,status_str:'success'},outputs:{'3':{adachi_originals:[{filename:'a'}],adachi_results:[{filename:'b'}]}}};
const r=new ResultRecovery({getGraph:()=>active,interval:60000,fetchApi:async path=>{calls++;assert.equal(path,'/history/task');if(fail)throw Error('offline');return {ok:true,json:async()=>({task:entry})};},onOutput:(n,o,id)=>output.push({n,o,id}),onTerminal:(...x)=>terminal.push(x)});
try {
 r.track(graph,'task','3');await r.recover();assert.equal(output.length,0);assert.equal(r.pending.size,1,'network failure retains the task even without any WebSocket events');
 fail=false;await r.recover();assert.equal(output.length,1);assert.equal(output[0].n,node);assert.equal(r.pending.size,0);
 r.track(graph,'task','3');await r.recover();assert.equal(output.length,1,'success cannot replay after adoption');
 r.delivered.clear();r.track(graph,'task','3');active={getNodeById:()=>node};await r.recover();assert.equal(output.length,1,'another graph must not receive a result with the same node ID');
 active=graph;r.track(graph,'task','3');graph.getNodeById=()=>({...node});await r.recover();assert.equal(output.length,1,'reconfigured nodes are not the queued node');graph.getNodeById=id=>String(id)==='3'?node:null;
 r.track(graph,'task','3');entry.outputs={};entry.status.status_str='error';await r.recover();assert.equal(terminal.length,1);assert.equal(r.pending.size,0);
 assert.ok(calls>=3);
} finally {r.destroy();}
console.log('Result recovery: lost notifications, offline retries, duplicate delivery, workflow/node replacement and terminal errors pass');

const nested={id:8,type:'AdachiImageCompare'},child={getNodeById:id=>String(id)==='8'?nested:null},container={id:5,subgraph:child},root={getNodeById:id=>String(id)==='5'?container:null};
let nestedResult;
const sub=new ResultRecovery({getGraph:()=>root,fetchApi:async()=>({ok:true,json:async()=>({nestedTask:{status:{completed:true,status_str:'success'},outputs:{'5:8':{adachi_originals:[{}],adachi_results:[{}]}}}})}),onOutput:n=>{nestedResult=n;}});
try{sub.track(root,'nestedTask','5:8');await sub.recover();assert.equal(nestedResult,nested);}finally{sub.destroy();}
console.log('Result recovery: native subgraph execution IDs resolve to the queued live comparison');
{
 let resolve,signal,discarded=0,delivered=0;
 const pending=new ResultRecovery({getGraph:()=>graph,onOutput:()=>delivered++,onDiscard:()=>discarded++,
  fetchApi:async(_path,options)=>{signal=options.signal;return new Promise(r=>resolve=r);}});
 pending.track(graph,'late','3');const task=pending.recover();pending.destroy();
 assert.equal(signal.aborted,true);assert.equal(discarded,1);
 resolve({ok:true,json:async()=>({late:{status:{completed:true},outputs:{'3':{adachi_originals:[{}],adachi_results:[{}]}}}})});
 await task;assert.equal(delivered,0,'destroyed recovery cannot deliver a late response');
 pending.track(graph,'new','3');assert.equal(pending.pending.size,0);assert.equal(pending.controllers.size,0);
}

// Interrupted and failed tasks are recorded as status_str='error' with
// completed=false. They are terminal and must settle instead of polling forever.
{
  const graph2={getNodeById:id=>String(id)==='3'?node:null};
  let terminal=[];
  const interrupted={status:{completed:false,status_str:'error'},outputs:{}};
  const rec=new ResultRecovery({getGraph:()=>graph2,interval:60000,
    fetchApi:async path=>path==='/queue'?{ok:true,json:async()=>({queue_running:[],queue_pending:[]})}:{ok:true,json:async()=>({task2:interrupted})},
    onOutput:()=>{},onTerminal:(n,e)=>{terminal.push(e.status.status_str);}});
  try{
    rec.track(graph2,'task2','3');
    await rec.recover();
    assert.equal(rec.pending.size,0,'an interrupted task no longer stays pending');
    assert.equal(terminal.length,1,'the interrupted task reports terminal once');
  }finally{rec.destroy();}
  console.log('Result recovery: interrupted/failed tasks with completed=false settle instead of polling forever');
}

// A task that vanished from both history and the queue was deleted, wiped or
// lost to a server restart: settle it rather than spin on an empty history.
{
  const graph3={getNodeById:id=>String(id)==='3'?node:null};
  let terminal=[];
  const rec=new ResultRecovery({getGraph:()=>graph3,interval:60000,
    fetchApi:async path=>path==='/queue'
      ?{ok:true,json:async()=>({queue_running:[[1,'other-task',{}, {}, []]],queue_pending:[]})}
      :{ok:true,json:async()=>({})},
    onOutput:()=>{},onTerminal:(n,e)=>{terminal.push(e);}});
  try{
    rec.track(graph3,'lost-task','3');
    await rec.recover();
    assert.equal(rec.pending.size,0,'a task missing from history and queue is not polled forever');
    assert.equal(terminal.length,1,'the vanished task reports terminal once');
    assert.equal(terminal[0].status.vanished,true,'the vanished terminal carries the vanished flag');
  }finally{rec.destroy();}
  console.log('Result recovery: queue-and-history-absent tasks settle instead of polling forever');
}

// A failed queue read must never be mistaken for an empty queue.
{
  const graph5={getNodeById:id=>String(id)==='3'?node:null};
  let terminal=0;
  const rec=new ResultRecovery({getGraph:()=>graph5,interval:60000,
    fetchApi:async path=>path==='/queue'
      ?{ok:false,status:503,json:async()=>({})}
      :{ok:true,json:async()=>({})},
    onOutput:()=>{},onTerminal:()=>{terminal++;}});
  try{
    rec.track(graph5,'queued-unreadable','3');
    await rec.recover();
    assert.equal(rec.pending.size,1,'a failed queue read leaves the task pending');
    assert.equal(terminal,0,'a failed queue read does not declare the task lost');
  }finally{rec.destroy();}
  console.log('Result recovery: a failed queue read is not treated as an empty queue');
}

// A task that finishes in the window between the history and queue reads must
// still deliver its result, not be reported as vanished.
{
  const graph6={getNodeById:id=>String(id)==='3'?node:null};
  let historyCalls=0,terminal=0,delivered=0;
  const done={outputs:{'3':{adachi_originals:[{filename:'a'}],adachi_results:[{filename:'b'}]}},status:{completed:true,status_str:'success'}};
  const rec=new ResultRecovery({getGraph:()=>graph6,interval:60000,
    fetchApi:async path=>{
      if(path==='/queue')return {ok:true,json:async()=>({queue_running:[],queue_pending:[]})};
      historyCalls++;
      return {ok:true,json:async()=>(historyCalls===1?{}:{race:done})};
    },
    onOutput:()=>{delivered++;},onTerminal:()=>{terminal++;}});
  try{
    rec.track(graph6,'race','3');
    await rec.recover();
    assert.equal(delivered,1,'a task completed during the queue read delivers its result');
    assert.equal(terminal,0,'a task completed during the queue read is not reported vanished');
    assert.equal(rec.pending.size,0);
  }finally{rec.destroy();}
  console.log('Result recovery: re-reading history catches tasks finished during the queue read');
}

// A task still present in the queue must keep polling: an absent history entry
// is normal while it has not started or is still running.
{
  const graph4={getNodeById:id=>String(id)==='3'?node:null};
  let terminal=0;
  const rec=new ResultRecovery({getGraph:()=>graph4,interval:60000,
    fetchApi:async path=>path==='/queue'
      ?{ok:true,json:async()=>({queue_running:[],queue_pending:[[1,'alive-task',{}, {}, []]]})}
      :{ok:true,json:async()=>({})},
    onOutput:()=>{},onTerminal:()=>{terminal++;}});
  try{
    rec.track(graph4,'alive-task','3');
    await rec.recover();
    assert.equal(rec.pending.size,1,'a queued task stays pending');
    assert.equal(terminal,0,'a queued task is not reported terminal');
  }finally{rec.destroy();}
  console.log('Result recovery: queued tasks remain pending while the queue still holds them');
}
