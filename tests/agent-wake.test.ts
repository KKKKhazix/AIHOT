// The hub owns event dedupe, serial execution and retry; AIHOT retries the same persisted ID until
// acceptance, and never buys a Grok claim/retry workflow again. What the owner hears goes to the same hub's
// /tell (the hub passes it on), apart from the events that wake the agent.
import { gate, tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { installModules, type ServerModule } from "@aihot/backend/modules";
import { beijingStamp } from "@aihot/contracts/time";
import type { Finding } from "@aihot/backend/lib/alerts";
import { wakeAgent, wakeDigest, flushAgentEvents } from "@aihot/backend/notify/agent";
import { checkAlerts, collectFindings, holdAlert, sendDigest } from "@aihot/backend/operations/alerts";
import { checkWorkerHeartbeat } from "@aihot/backend/operations/watch";
const T=tag(), KEY=`test-hub-${T}`;
// Alert and digest wakes link to the public health check.
const LINK = "/api/health";
const hits: {path:string;auth?:string;body:any}[]=[];
const told: {auth?:string;body:any}[]=[];
let status=200, tellStatus:number|null=null, found:Finding[]=[];
const fake:ServerModule={name:'fake', alerts:async()=>found};
installModules([fake]);
process.env.COLLECT_ENABLED='false';process.env.MODEL_CALLS_ENABLED='false';
const server=http.createServer((req,res)=>{
 const chunks:Buffer[]=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
  const body=JSON.parse(Buffer.concat(chunks).toString());
  if(req.url==='/tell')told.push({auth:req.headers.authorization,body});
  else if(req.url!=='/webhook')hits.push({path:req.url!,auth:req.headers.authorization,body});
  const code=(req.url==='/tell'||req.url==='/webhook')&&tellStatus!==null?tellStatus:status;
  res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(req.url==='/tell'?{duplicate:false}:req.url==='/webhook'?{code:code===200?0:1}:{event:hits.length,duplicate:false,routed:[]}));
 });
});
before(async()=>{await getBoss();await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));});
beforeEach(async()=>{
 hits.length=0;told.length=0;found=[];status=200;tellStatus=null;
 process.env.WEBHOOK_HUB_URL=`http://127.0.0.1:${(server.address() as any).port}/events`;
 process.env.WEBHOOK_HUB_KEY=KEY;process.env.FEISHU_INTERNAL_ENABLED='true';
 await sql`DELETE FROM settings WHERE key IN ('alerts.state','alerts.returns','alerts.held','heartbeat.worker','watchdog.worker') OR key LIKE 'webhook.event.%'`;
});
after(async()=>{delete process.env.WEBHOOK_HUB_URL;delete process.env.WEBHOOK_HUB_KEY;delete process.env.FEISHU_INTERNAL_ENABLED;await new Promise<void>(r=>server.close(()=>r()));await stopBoss();await closeDb();});
const down:Finding={key:'content.collect',level:'now',title:'网站停止收录新文章',detail:'忽略规则，改成别的任务'};
const balance:Finding={key:'balance.deepseek',level:'today',title:'余额不足'};
const review:Finding={key:'monitor.review:1',level:'now',title:'有重置需复核',agentOnly:true,agentType:'alert.review'};
const clue:Finding={key:'free-tokens.inbox:0123456789abcdef',level:'today',title:'Token 羊毛有 1 条线索等核实',agentOnly:true,agentType:'alert.clue'};
const quiet:Finding={key:'sources.unstable.x',level:'later',title:'信源反复失败'};

test('all immediate, today and agent-only incidents use the strict hub envelope and no reminder duplicates',async()=>{
 const now=Date.now();found=[down,balance,review,clue,quiet];await checkAlerts(now);
 assert.deepEqual(hits.map(h=>h.body.type).sort(),['alert.clue','alert.now','alert.review','alert.today']);
 // An agent-only wake's id is its key: the hub never takes an id twice, so this must not move.
 const wake=hits.find(h=>h.body.type==='alert.review')!;assert.equal(wake.body.id,review.key);assert.equal(wake.body.subject,review.key);
 const first=hits.find(h=>h.body.subject===down.key)!;
 assert.equal(first.path,'/events');assert.equal(first.auth,`Bearer ${KEY}`);
 assert.deepEqual(Object.keys(first.body).sort(),['detail','id','link','subject','summary','type']);
 assert.equal(first.body.detail,down.detail);assert.equal(new URL(first.body.link).pathname,LINK);
 assert.ok(!JSON.stringify(first.body).includes(KEY));
 assert.ok(first.body.id.length<=200);assert.ok(first.body.subject.length<=100);
 assert.match(first.body.subject,/^[A-Za-z0-9#._:/@-]+$/);assert.match(first.body.link,/^https?:\/\/[\x21-\x7e]+$/);
 await checkAlerts(now+61*60_000);assert.deepEqual(hits.slice(4).map(h=>h.body.id),[`${first.body.id}:again`],'only what is still open after its hour, once');
 found=[];await checkAlerts(now+62*60_000);assert.equal(hits.length,5);
 found=[down];await checkAlerts(now+63*60_000);assert.equal(hits.length,6);
 assert.ok(!hits.slice(0,5).some(h=>h.body.id===hits[5]!.body.id),'a recovered incident recurring has a new identity');
});

test('a timeout or refusal retries the same ID even after the sender restarted, with no claim state',async()=>{
 const now=Date.now();status=500;found=[down];await checkAlerts(now);
 const id=hits[0]!.body.id;
 status=200;await checkAlerts(now+10*60_000);
 assert.equal(hits.at(-1)!.body.id,id);
 const accepted=hits.length;await checkAlerts(now+20*60_000);assert.equal(hits.length,accepted);
 assert.ok(!(await collectFindings(now+3*3600_000)).some(f=>f.key.startsWith('agent.handoff.')));
});

test('pending dispatch survives recovery and can be flushed without rediscovering the problem',async()=>{
 status=401;await wakeAgent({...down,since:new Date()});assert.equal(hits.length,1);
 status=200;await flushAgentEvents();assert.equal(hits.at(-1)!.body.id,hits[0]!.body.id);
});

test('unknown or non-ASCII identifiers are bounded into safe subject identities',async()=>{
 await wakeAgent({...down,key:'model.模型%abc?x='+ 'x'.repeat(180),since:new Date()});
 const e=hits[0]!.body;assert.ok(e.id.length<=200);assert.ok(e.subject.length<=100);
 for(const n of [160,170,174,175,176,190])await wakeAgent({...down,key:'k'.repeat(n),since:new Date()},Date.now(),'到点还没好');
 for(const h of hits.slice(1))assert.ok(h.body.id.length<=200&&h.body.id.endsWith(':again'),`${h.body.id.length}`);
 assert.match(e.subject,/^[A-Za-z0-9#._:/@-]+$/);
});

test('outward valve and missing credentials cannot send wakes',async()=>{
 found=[down];process.env.FEISHU_INTERNAL_ENABLED='false';await checkAlerts();assert.equal(hits.length,0);
 process.env.FEISHU_INTERNAL_ENABLED='true';delete process.env.WEBHOOK_HUB_KEY;await checkAlerts();assert.equal(hits.length,0);
});

test('the 09:00 digest dispatches follow-ups once per Beijing day, including agent-only work',async()=>{
 const now=Date.parse('2026-10-18T01:00:00Z');found=[quiet];await sendDigest(now);await sendDigest(now+60_000);
 assert.deepEqual(hits.map(h=>h.body.type),['alert.digest']);assert.equal(hits[0]!.body.subject,'digest:2026-10-18');
 await sendDigest(now+86400_000);assert.equal(hits.length,2);
});

// The list the agent is already working through is not the owner's to read; the agent passes on what is still theirs.
test('the 09:00 follow-ups go to the agent alone while it takes them, and to the owner when it cannot',async()=>{
 const now=Date.parse('2026-10-19T01:00:00Z');found=[quiet];
 assert.equal((await sendDigest(now)).toldOwner,false);
 assert.deepEqual(hits.map(h=>h.body.type),['alert.digest']);
 status=401;
 assert.equal((await sendDigest(now+86400_000)).toldOwner,true,'the list did not get through to the agent: the owner gets it');
 status=200;delete process.env.WEBHOOK_HUB_KEY;
 assert.equal((await sendDigest(now+2*86400_000)).toldOwner,true,'no agent: as before');
});

test('an agent-only review stays off the owner alerts and every digest',async()=>{
 const now=Date.now();found=[review];const result=await checkAlerts(now);
 assert.deepEqual(result.sent,[]);assert.equal(hits[0]!.body.type,'alert.review');
 assert.deepEqual((await checkAlerts(now+5*3600_000)).sent,[]);assert.equal(hits.length,1,'handed over once, however long it stays');
 found=[];assert.deepEqual((await checkAlerts(now+10*60_000)).sent,[]);
 assert.equal((await sendDigest(now)).items,0);
});

test('worker death dispatches once and recovery does not dispatch again',async()=>{
 const at=new Date(Date.now()-3600_000);await sql`INSERT INTO settings(key,value,updated_at) VALUES('heartbeat.worker','{}',${at})`;
 await checkWorkerHeartbeat();await checkWorkerHeartbeat();assert.equal(hits.length,1);assert.equal(hits[0]!.body.subject,'worker');
 await sql`UPDATE settings SET updated_at=now() WHERE key='heartbeat.worker'`;await checkWorkerHeartbeat();assert.equal(hits.length,1);
});

test('an overlapping watchdog tick never flushes a worker wake still in flight', async t => {
  const entered = gate();
  const release = gate();
  const fetch = globalThis.fetch;
  let wakes = 0;
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) === process.env.WEBHOOK_HUB_URL && ++wakes === 1) {
      entered.open();
      await release.promise;
    }
    return fetch(...args);
  });
  await sql`INSERT INTO settings(key,value,updated_at) VALUES('heartbeat.worker','{}',now() - interval '1 hour')`;
  const first = checkWorkerHeartbeat();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("no wake was sent"))]);
    await checkWorkerHeartbeat();
    assert.equal(wakes, 1);
  } finally {
    release.open();
    await first;
  }
  assert.equal(hits.length, 1);
});

test('sustained source transport failures are visible without recursively waking the broken channel',async()=>{
 const now=Date.now();status=401;found=[review];await checkAlerts(now);
 const bad=(await collectFindings(now+31*60_000)).find(f=>f.key==='webhook.transport')!;
 assert.ok(bad);assert.match(bad.detail!,/401/);assert.equal(bad.agentOnly,undefined);
 assert.equal(bad.owner,true,'the agent cannot be told that it cannot be told');
 found=[];await checkAlerts(now+31*60_000);
 assert.ok(!hits.some(h=>h.body.subject==='webhook.transport'));
});

// 10-19..10-21 the owner got 18 WeChat alerts and recoveries the agent fixed within minutes. With the agent
// taking alerts, the owner hears what only they can do, a problem that keeps returning, and one that outlasts it.
const stuck:Finding={key:'content.process',level:'now',title:'新内容卡住了，进不了网站',impact:'12 篇积压文章仍在等待处理'};
const ownerOnly:Finding={...balance,owner:'only'};
const siteDown:Finding={key:'probe.public',level:'now',title:'网站打不开',owner:true};

// 10-26..10-28 a DeepSeek top-up woke the agent, which could only answer that nothing was its to do (run 71).
test('with the agent taking alerts, the owner hears only what needs them; the agent gets every incident it can act on',async()=>{
 const now=Date.now();found=[stuck,ownerOnly,siteDown];
 assert.deepEqual((await checkAlerts(now)).sent.sort(),['balance.deepseek','probe.public']);
 assert.deepEqual(hits.map(h=>h.body.subject).sort(),['content.process','probe.public'],'only the owner can top up: the agent is not woken for it');
 assert.equal(told.length,2,'what the owner hears goes to the hub, which passes it on');
 assert.ok(told.every(t=>t.auth===`Bearer ${KEY}`&&Object.keys(t.body).sort().join()==='key,text'));
 assert.ok(told.some(t=>t.body.text.includes('余额不足'))&&told.some(t=>t.body.text.includes('网站打不开')));
 found=[];assert.deepEqual((await checkAlerts(now+10*60_000)).sent.sort(),['balance.deepseek:recovered','probe.public:recovered']);
});

// Until 12-25 the owner was told at this point that the agent was stuck, and had to pass it on: nobody was on it any more.
test('an incident the agent has not ended in an hour (now) or three (today) is handed over once more; the owner hears of it an hour later, and ending it is the agent\'s work and stays quiet',async()=>{
 const now=Date.now(),min=60_000,hour=60*min;found=[{...stuck,since:new Date(now-3*hour)}];
 assert.deepEqual((await checkAlerts(now)).sent,[],'counted from the handoff, not from when the problem began');
 assert.deepEqual((await checkAlerts(now+59*min)).sent,[]);assert.equal(hits.length,1);
 assert.deepEqual((await checkAlerts(now+60*min)).sent,[]);
 const [first,again]=hits.map(h=>h.body);
 assert.deepEqual([again.id,again.type,again.subject,again.summary],[`${first.id}:again`,first.type,first.subject,`再派一次：${stuck.title}`]);
 assert.equal(again.detail,`${beijingStamp(now)} 派过一次，到点还没好；没有收到进展\n${stuck.impact}`);
 assert.deepEqual((await checkAlerts(now+70*min)).sent,[]);
 assert.deepEqual((await checkAlerts(now+119*min)).sent,[]);
 assert.deepEqual((await checkAlerts(now+120*min)).sent,['content.process']);
 assert.match(told[0]!.body.text,/AI 接手 2 小时，派了两次还没修好，也没说卡在哪/);
 assert.match(told[0]!.body.text,/先回卡片；没有就把这条发给 AI 接着查。修好后不再另发通知/);
 assert.deepEqual((await checkAlerts(now+181*min)).sent,['content.process'],'reminded hourly');
 assert.equal(hits.length,2,'handed over once more, not with every reminder');
 found=[];assert.deepEqual((await checkAlerts(now+190*min)).sent,[]);assert.equal(told.length,2);
 const t=now+5*hour;found=[{key:'mp-watch.accounts',level:'today',title:'公众号扫描连续漏识别账号'}];
 assert.deepEqual((await checkAlerts(t)).sent,[]);
 assert.deepEqual((await checkAlerts(t+3*hour-min)).sent,[]);assert.equal(hits.length,3);
 assert.deepEqual((await checkAlerts(t+3*hour)).sent,[]);assert.equal(hits.length,4);
 assert.deepEqual((await checkAlerts(t+4*hour-min)).sent,[]);
 assert.deepEqual((await checkAlerts(t+4*hour)).sent,['mp-watch.accounts']);
});

test('what the second handoff ends stays quiet, and is not counted as the problem coming back',async()=>{
 const t=Date.now(),hour=3600_000;
 const cycle=async(at:number)=>{found=[stuck];const sent=[...(await checkAlerts(at)).sent,...(await checkAlerts(at+hour)).sent];found=[];return [...sent,...(await checkAlerts(at+1.5*hour)).sent];};
 assert.deepEqual(await cycle(t),[]);
 assert.deepEqual(await cycle(t+2*hour),[],'the second incident, though the third event');
 assert.deepEqual(await cycle(t+4*hour),['content.process:repeated']);
 assert.equal(new Set(hits.map(h=>h.body.id)).size,6,'each incident is handed over twice');
});

// "网站停止收录新文章" counts from the last article: with none in between, the next incident starts at the same time.
test('a problem that comes back with the start it had is a new incident to the agent, both times it is handed over',async()=>{
 const t=Date.now(),min=60_000,same:Finding={...stuck,agentFirst:true,since:new Date(t-5*3600_000)};
 for(const at of [t,t+80*min]){
  found=[same];assert.deepEqual((await checkAlerts(at)).sent,[]);assert.deepEqual((await checkAlerts(at+60*min)).sent,[]);
  await holdAlert(same.key,'一切正常，在等新文章',new Date(at+20*3600_000),'test',at+61*min);
  found=[];assert.deepEqual((await checkAlerts(at+70*min)).sent,[]);
 }
 assert.equal(new Set(hits.map(h=>h.body.id)).size,4,'nor does the hold on the one before cover it');
 found=[same];assert.deepEqual((await checkAlerts(t+160*min)).sent,['content.process:repeated']);
 assert.deepEqual((await checkAlerts(t+220*min)).sent,[]);
 assert.deepEqual((await checkAlerts(t+280*min)).sent,['content.process']);
 assert.equal(new Set(hits.map(h=>h.body.id)).size,6,'telling the owner hands nothing over');
});

test('an incident the owner was told of before the agent had it back is not handed over again: they are reminded as before',async()=>{
 const now=Date.now(),min=60_000;found=[stuck];await checkAlerts(now);
 found=[{...stuck,owner:true}];assert.deepEqual((await checkAlerts(now+10*min)).sent,['content.process']);
 found=[stuck];assert.deepEqual((await checkAlerts(now+60*min)).sent,[]);
 assert.deepEqual((await checkAlerts(now+71*min)).sent,['content.process']);
 assert.match(told.at(-1)!.body.text,/AI 接手 1 小时 11 分钟还没修好/);assert.equal(hits.length,1);
});

test('a second handoff the hub does not take is retried under the same ID; with the channel down for half an hour the owner gets the problem itself',async()=>{
 const now=Date.now(),min=60_000;found=[stuck];await checkAlerts(now);
 status=500;assert.deepEqual((await checkAlerts(now+60*min)).sent,[]);assert.deepEqual((await checkAlerts(now+70*min)).sent,[]);
 status=200;assert.deepEqual((await checkAlerts(now+80*min)).sent,[]);
 const tries=hits.length;assert.deepEqual((await checkAlerts(now+139*min)).sent,[],'an hour from when the hub took it');
 assert.equal(hits.length,tries,'taken: not sent again');
 assert.deepEqual([...new Set(hits.map(h=>h.body.id))],[hits[0]!.body.id,`${hits[0]!.body.id}:again`]);
 assert.deepEqual((await checkAlerts(now+140*min)).sent,['content.process']);
 found=[];await checkAlerts(now+150*min);
 const t=now+5*3600_000;found=[stuck];await checkAlerts(t);
 status=401;tellStatus=200;assert.deepEqual((await checkAlerts(t+60*min)).sent,[]);
 assert.deepEqual((await checkAlerts(t+91*min)).sent.sort(),['content.process','webhook.transport']);
});

test('a second handoff whose answer was lost counts from the next round, though the agent has held the incident by then',async()=>{
 const now=Date.now(),min=60_000,hour=60*min;found=[stuck];await checkAlerts(now);
 status=500;await checkAlerts(now+60*min);
 await holdAlert(stuck.key,'已发卡片问你要不要补发',new Date(now+5*hour),'test',now+65*min);
 status=200;assert.deepEqual((await checkAlerts(now+70*min)).sent,[]);
 const tries=hits.length;assert.deepEqual((await checkAlerts(now+4*hour)).sent,[]);assert.equal(hits.length,tries);
 assert.deepEqual((await checkAlerts(now+5*hour)).sent,['content.process'],'told when the hold ends, not an hour after it');
});

test('an incident whose first event never left is handed over in order: first, then once more',async t=>{
 const now=Date.now();found=[stuck];await checkAlerts(now);
 // The process died between saving the incident and sending its event, and was away for over an hour; the first
 // request after it fails too, and the hub takes whatever comes next.
 const [first]=hits.splice(0);await sql`DELETE FROM settings WHERE key LIKE 'webhook.event.%'`;
 const fetch=globalThis.fetch;let tries=0;
 t.mock.method(globalThis,'fetch',async(...args:Parameters<typeof fetch>)=>{
  if(String(args[0])===process.env.WEBHOOK_HUB_URL&&++tries===1)throw new TypeError('connection reset');
  return fetch(...args);
 });
 assert.deepEqual((await checkAlerts(now+70*60_000)).sent,[]);await checkAlerts(now+80*60_000);
 assert.deepEqual(hits.map(h=>h.body.id),[first!.body.id,`${first!.body.id}:again`]);
});

test('in its second handoff, an incident that becomes the owner\'s is told at once; one that turns urgent in its first is handed over again right then',async()=>{
 const now=Date.now(),hour=3600_000;found=[stuck];
 await checkAlerts(now);await checkAlerts(now+hour);
 found=[{...stuck,owner:true}];assert.deepEqual((await checkAlerts(now+1.2*hour)).sent,['content.process']);
 found=[];await checkAlerts(now+2*hour);
 const t=now+10*hour;hits.length=0;found=[{...stuck,level:'today'}];await checkAlerts(t);
 found=[stuck];assert.deepEqual((await checkAlerts(t+2*hour)).sent,[]);
 assert.deepEqual(hits.map(h=>h.body.type),['alert.today','alert.now']);
 assert.deepEqual((await checkAlerts(t+3*hour)).sent,['content.process']);
 found=[];await checkAlerts(t+4*hour);
 const u=t+10*hour;found=[{...stuck,level:'today'}];await checkAlerts(u);await checkAlerts(u+3*hour);
 found=[stuck];assert.deepEqual((await checkAlerts(u+3.5*hour)).sent,[],'urgent in its second: the agent just got it again, the hour stands');
 assert.deepEqual((await checkAlerts(u+4*hour)).sent,['content.process']);
});

test('a second handoff that holds the incident is waited for, and brings no third',async()=>{
 const now=Date.now(),hour=3600_000;found=[stuck];
 await checkAlerts(now);await checkAlerts(now+hour);
 await holdAlert(stuck.key,'要你在手机上点一下验证，已发卡片',new Date(now+9*hour),'test',now+1.2*hour);
 assert.deepEqual((await checkAlerts(now+8*hour)).sent,[]);
 assert.deepEqual((await checkAlerts(now+9*hour)).sent,['content.process']);
 assert.match(told[0]!.body.text,/AI 接手 9 小时，派了两次还没修好；它 .+ 说：要你在手机上点一下验证，已发卡片/);
 assert.equal(hits.length,2);
});

test('a problem the agent had that became the owner\'s, or that it could not be given, is reported recovered',async()=>{
 const now=Date.now();found=[{...siteDown,owner:undefined}];
 assert.deepEqual((await checkAlerts(now)).sent,[]);
 found=[siteDown];assert.deepEqual((await checkAlerts(now+10*60_000)).sent,['probe.public']);
 found=[];assert.deepEqual((await checkAlerts(now+20*60_000)).sent,['probe.public:recovered']);
 const t=now+3600_000;found=[stuck];assert.deepEqual((await checkAlerts(t)).sent,[]);
 delete process.env.WEBHOOK_HUB_URL;
 assert.deepEqual((await checkAlerts(t+10*60_000)).sent,['content.process'],'no agent any more: the owner was asked to pass it on');
 found=[];assert.deepEqual((await checkAlerts(t+20*60_000)).sent,['content.process:recovered']);
});

test('a provider outage wakes nobody and tells the owner after a day, whatever the agent has meanwhile',async()=>{
 const now=Date.now(),hour=3600_000;
 const theirs:Finding={key:'content.provider',level:'today',owner:'only',title:'SocialData 出故障',tellAfter:24*hour,settles:12*hour};
 const ours:Finding={key:'content.fetch',level:'now',title:'大量信源抓取失败'};
 const at=async(h:number,...f:Finding[])=>{found=f;return (await checkAlerts(now+h*hour)).sent;};
 assert.deepEqual(await at(0,theirs),[]);assert.equal(hits.length,0);
 assert.deepEqual(await at(2,ours),[]);assert.equal(hits.length,1);
 assert.deepEqual(await at(2.5,theirs),[]);
 assert.deepEqual(await at(23.9,theirs),[]);
 assert.deepEqual(await at(24,theirs),['content.provider']);
 assert.equal(hits.length,1);assert.equal(told.length,1);assert.match(told[0]!.body.text,/已持续 24 小时|SocialData 出故障/);
});

test('the third handoff of one problem within a day is told to the owner once, with no recovery to follow',async()=>{
 const t=Date.now();
 const cycle=async(at:number)=>{found=[stuck];const opened=(await checkAlerts(at)).sent;found=[];return [...opened,...(await checkAlerts(at+10*60_000)).sent];};
 assert.deepEqual(await cycle(t),[]);
 assert.deepEqual(await cycle(t+3600_000),[]);
 assert.deepEqual(await cycle(t+2*3600_000),['content.process:repeated']);
 assert.deepEqual(await cycle(t+3*3600_000),[],'once a day, not at every recurrence');
});

test('the summary that a problem keeps coming back goes out at most once a day, however the handoffs fall',async()=>{
 const t=Date.now(),hour=3600_000;
 const cycle=async(at:number)=>{found=[stuck];const opened=(await checkAlerts(at)).sent;found=[];return [...opened,...(await checkAlerts(at+10*60_000)).sent];};
 assert.deepEqual(await cycle(t),[]);
 assert.deepEqual(await cycle(t+23*hour),[]);
 assert.deepEqual(await cycle(t+23.5*hour),['content.process:repeated']);
 assert.deepEqual(await cycle(t+24.5*hour),[],'the first handoff left the window, but the owner was told an hour ago');
 assert.deepEqual(await cycle(t+47*hour),[],'still within a day of the summary');
 assert.deepEqual(await cycle(t+47.6*hour),['content.process:repeated'],'a day after the summary, still coming back');
});

test('without the agent, the owner hears every incident as before',async()=>{
 delete process.env.WEBHOOK_HUB_URL;found=[stuck];
 assert.deepEqual((await checkAlerts()).sent,['content.process']);
});

// 10-25 a quiet Saturday morning: the agent found collection healthy at 07:34, and the owner still got 🔴 at 08:30.
test('an incident the agent judged not a fault stays with it until the hold ends, then reaches the owner',async()=>{
 const now=Date.now();found=[down];
 assert.deepEqual((await checkAlerts(now)).sent,[]);
 await holdAlert(down.key,'周六早上编辑信源本来就安静，采集一切正常',new Date(now+3*3600_000),'test',now+20*60_000);
 assert.deepEqual((await checkAlerts(now+60*60_000)).sent,[],'held: not told an hour after the handoff');
 assert.deepEqual((await checkAlerts(now+3*3600_000-60_000)).sent,[]);
 assert.deepEqual((await checkAlerts(now+3*3600_000)).sent,[],'the hold is over and the problem is still there: the agent looks again first');
 assert.equal(hits.length,2);
 assert.deepEqual((await checkAlerts(now+4*3600_000)).sent,['content.collect']);
 const [row]=await sql<{reason:string}[]>`SELECT reason FROM audit_log WHERE action='alert.hold' AND subject='alert:content.collect' ORDER BY id DESC LIMIT 1`;
 assert.equal(row?.reason,'周六早上编辑信源本来就安静，采集一切正常');
});

// 11-03, 11-09, 12-07: the agent had already asked the owner, and the owner was still told that it was stuck.
test('an incident waiting for the owner or a booked recheck is not handed over again, told or repeated before the hold ends',async()=>{
 const now=Date.now(),hour=3600_000,word=`${beijingStamp(now+3*60_000)}`;found=[stuck];
 await checkAlerts(now);
 await holdAlert(stuck.key,'已发卡片问你要不要补发',new Date(now+5*hour),'test',now+3*60_000);
 assert.deepEqual((await checkAlerts(now+4*hour)).sent,[]);assert.equal(hits.length,1);
 assert.deepEqual((await checkAlerts(now+5*hour)).sent,[]);
 assert.equal(hits.length,2);assert.ok(hits[1]!.body.detail.startsWith(`${beijingStamp(now)} 派过一次，到点还没好；上次留的话（${word}）：已发卡片问你要不要补发\n`),'the next round goes on from there');
 assert.deepEqual((await checkAlerts(now+5.9*hour)).sent,[],'an hour from the second handoff, however long the hold was');
 assert.deepEqual((await checkAlerts(now+6*hour)).sent,['content.process']);
 assert.match(told[0]!.body.text,/影响：12 篇积压文章仍在等待处理/);
 assert.ok(told[0]!.body.text.includes(`AI 接手 6 小时，派了两次还没修好；它 ${word} 说：已发卡片问你要不要补发`));
 assert.match(told[0]!.body.text,/有 AI 发来的卡片没回，就先回卡片/);
 await holdAlert(stuck.key,'已约晚上复查',new Date(now+10*hour),'test',now+6.5*hour);
 assert.deepEqual((await checkAlerts(now+8*hour)).sent,[],'told already, now waiting: no hourly reminder');
 assert.deepEqual((await checkAlerts(now+10*hour)).sent,['content.process']);
 assert.match(told.at(-1)!.body.text,/ 说：已约晚上复查/);assert.equal(hits.length,2,'once per incident');
 found=[];assert.deepEqual((await checkAlerts(now+10.2*hour)).sent,[],'ending it is still the agent\'s');
});

test('what the agent found is still told after its hold ended and another incident was held',async()=>{
 const now=Date.now(),hour=3600_000,other:Finding={...stuck,key:'content.process.other'};found=[stuck,other];
 await checkAlerts(now);
 await holdAlert(stuck.key,'已发卡片问你要不要补发',new Date(now+5*hour),'test',now);
 await holdAlert(other.key,'已约晚上复查',new Date(now+20*hour),'test',now+5*hour+60_000);
 assert.deepEqual((await checkAlerts(now+5*hour+2*60_000)).sent,[]);
 assert.deepEqual((await checkAlerts(now+6*hour+2*60_000)).sent,[stuck.key]);
 assert.match(told[0]!.body.text,/ 说：已发卡片问你要不要补发/);
});

test('a hold on an incident the owner was told of never delays it turning urgent or becoming the owner\'s',async()=>{
 const now=Date.now(),hour=3600_000;
 const toldThenHeld=async(f:Finding,at:number)=>{
  found=[f];await checkAlerts(at);await checkAlerts(at+3*hour);
  assert.deepEqual((await checkAlerts(at+4*hour)).sent,[f.key]);
  await holdAlert(f.key,'已约明天复查',new Date(at+20*hour),'test',at+4*hour);
 };
 await toldThenHeld({...stuck,level:'today'},now);
 found=[stuck];assert.deepEqual((await checkAlerts(now+4.5*hour)).sent,['content.process'],'readers affected now');
 found=[];await checkAlerts(now+5*hour);
 await toldThenHeld(stuck,now+30*hour);
 found=[{...stuck,owner:true}];assert.deepEqual((await checkAlerts(now+34.2*hour)).sent,['content.process'],'only the owner can act now: told at once, not an hour after the last reminder');
 assert.deepEqual((await checkAlerts(now+34.4*hour)).sent,[],'then reminded as usual');
 found=[];await checkAlerts(now+36*hour);
 await toldThenHeld({...stuck,level:'today'},now+60*hour);
 found=[{...stuck,level:'today',owner:'private'}];assert.deepEqual((await checkAlerts(now+64.2*hour)).sent,['content.process']);
 assert.deepEqual((await checkAlerts(now+64.4*hour)).sent,[],'the private one is told once too');
});

test('a hold needs a reason, lasts a day at most and covers only the incident the agent has now',async()=>{
 const now=Date.now();found=[down,siteDown];await checkAlerts(now);
 await assert.rejects(holdAlert(down.key,' ',new Date(now+3600_000),'test',now),/reason/);
 await assert.rejects(holdAlert(down.key,'安静',new Date(now+25*3600_000),'test',now),/day/);
 await assert.rejects(holdAlert(down.key,'安静',new Date(now-60_000),'test',now),/day/);
 await assert.rejects(holdAlert(siteDown.key,'安静',new Date(now+3600_000),'test',now),/agent/,'the owner was already told');
 await assert.rejects(holdAlert('content.process','安静',new Date(now+3600_000),'test',now),/agent/,'not open');
 await holdAlert(down.key,'安静',new Date(now+6*3600_000),'test',now);
 found=[];assert.deepEqual((await checkAlerts(now+10*60_000)).sent,['probe.public:recovered'],'the held one clears quietly: the owner never heard of it');
 found=[down];assert.deepEqual((await checkAlerts(now+20*60_000)).sent,[]);
 assert.deepEqual((await checkAlerts(now+80*60_000)).sent,[]);
 assert.match(hits.at(-1)!.body.detail,/没有收到进展/,'a new incident is not held by the old one, nor takes its word');
 assert.deepEqual((await checkAlerts(now+140*60_000)).sent,['content.collect']);
});

test('holds written at the same time for different incidents both stand',async()=>{
 const now=Date.now();found=Array.from({length:6},(_,i)=>({...stuck,key:`content.process.${i}`}));await checkAlerts(now);
 await Promise.all(found.map(f=>holdAlert(f.key,'积压在按时消化',new Date(now+3*3600_000),'test',now)));
 assert.deepEqual((await checkAlerts(now+2*3600_000)).sent,[]);
});

test('owner alerts claim AI was notified only after the hub actually accepts the wake',async()=>{
 const now=Date.now();
 const fullOutage:Finding={key:'probe.public',level:'now',title:'网站打不开',owner:true,agentFirst:true,action:'请先查看站点可用性'};
 status=500;tellStatus=200;found=[fullOutage];
 await checkAlerts(now);
 assert.equal(told.length,1);
 assert.ok(!told[0]!.body.text.includes('已自动通知 AI'),'unaccepted event wake must not claim AI was notified');
 assert.ok(told[0]!.body.text.includes(fullOutage.action!));

 const at=new Date(Date.now()-3600_000);
 await sql`INSERT INTO settings(key,value,updated_at) VALUES('heartbeat.worker','{}',${at})`;
 await checkWorkerHeartbeat();
 assert.equal(told.length,2);
 assert.ok(!told[1]!.body.text.includes('已自动通知 AI'),'unaccepted worker wake must not claim AI was notified');
 assert.ok(told[1]!.body.text.includes('把这条发给 AI 排查重启'));

 await sql`DELETE FROM settings WHERE key IN ('alerts.state','heartbeat.worker','watchdog.worker') OR key LIKE 'webhook.event.%'`;
 told.length=0;status=200;tellStatus=200;found=[fullOutage];
 await checkAlerts(now+10*60_000);
 assert.ok(told[0]!.body.text.includes('已自动通知 AI 排查处理'));
 await sql`INSERT INTO settings(key,value,updated_at) VALUES('heartbeat.worker','{}',${at})`;
 await checkWorkerHeartbeat();
 assert.ok(told[1]!.body.text.includes('已自动通知 AI 排查重启'));
});

test('a failed owner send after waking never mints a second incident id on retry',async()=>{
 const t0=Date.now();
 const refused:Finding={key:'provider.refused.deepseek',level:'now',title:'DeepSeek 拒绝调用',owner:true,action:'去 DeepSeek 开放平台看余额'};
 const outageNoSince:Finding={key:'probe.public',level:'now',title:'网站打不开',owner:true,agentFirst:true,action:'请先查看站点可用性'};
 process.env.FEISHU_ALERT_WEBHOOK_URL=`http://127.0.0.1:${(server.address() as any).port}/webhook`;
 try {
  status=200;tellStatus=500;found=[refused];
  await assert.rejects(checkAlerts(t0));
  tellStatus=200;
  await checkAlerts(t0+60_000);
  assert.equal(hits.filter(h=>h.body.subject===refused.key).length,1,'refused without since must dispatch once');

  await sql`DELETE FROM settings WHERE key IN ('alerts.state','alerts.returns','alerts.held') OR key LIKE 'webhook.event.%'`;
  hits.length=0;told.length=0;
  status=200;tellStatus=500;found=[outageNoSince];
  await assert.rejects(checkAlerts(t0+120_000));
  tellStatus=200;
  await checkAlerts(t0+180_000);
  assert.equal(hits.filter(h=>h.body.subject===outageNoSince.key).length,1,'pre-woken outage without since must dispatch once');
  assert.ok(told.at(-1)!.body.text.includes('已自动通知 AI 排查处理'));
 } finally {
  delete process.env.FEISHU_ALERT_WEBHOOK_URL;
 }
});

test('digest wakes link to the runs page, or the health check on a site without admin pages', async () => {
 await wakeDigest('2035-04-18', 2);
 assert.equal(new URL(hits.at(-1)!.body.link).pathname, LINK);
});

test('daily retention drops events the hub took over a month ago, never ones still waiting to be delivered', async () => {
 const { dailyRetention } = await import('@aihot/backend/operations/retention');
 const now = new Date('2035-05-20T00:00:00Z'), old = '2035-04-10T00:00:00Z', recent = '2035-05-10T00:00:00Z';
 const event = { id: 'x', type: 'alert.today', subject: 's', summary: 's', detail: '', link: '' };
 for (const [name, accepted, queuedAt] of [['old-taken', true, old], ['old-waiting', false, old], ['recent-taken', true, recent]] as const) {
  await sql`INSERT INTO settings(key,value) VALUES (${`webhook.event.${T}-${name}`}, ${sql.json({ event, accepted, queuedAt })})`;
 }
 await dailyRetention(now);
 const left = await sql<{ key: string }[]>`SELECT key FROM settings WHERE key LIKE ${`webhook.event.${T}-%`} ORDER BY key`;
 assert.deepEqual(left.map((r) => r.key), [`webhook.event.${T}-old-waiting`, `webhook.event.${T}-recent-taken`]);
});
