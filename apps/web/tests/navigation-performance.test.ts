// Failure modes, fixed before changing public loaders or prefetch:
// - returning to a page that was already open still needs the network;
// - query variants mix content/SEO, or restores lose their anchor;
// - hovering downloads pages, a press no longer loads data or its click asks again, scroll-through touches
//   download it, or a failed prefetch breaks the current page;
// - visits renew deadlines, expired/errors stay cached, or refresh stops working;
// - Agent tabs choose an invalid panel or leave canonical/history behind;
// - search downloads two whole pages, requests before opening, or never retries/updates suggestions.
// Reader work failures fixed before changing enhancement and return-position code:
// - offscreen code downloads/runs immediately, visible code stays plain, or raw copying changes;
// - tiny/linked pictures become zoom buttons, or language changes keep old handlers;
// - a deep return loses its anchor, or folded dates confuse the anchor search.
// Report kinds share one route module (routes/report-latest.tsx); fixed before changing what it keeps across kinds:
// - a month opened on one kind shows up on the next as its own list, or the page falls to the error boundary.
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { chromium, webkit, expect, type Browser } from "@playwright/test";
import { ENGLISH } from "@aihot/contracts/english";
import { parsePoolTab, POOL_FIELDS } from "@aihot/contracts/pool-filters";
import { ITEM_COPY } from "@aihot/site";
import type { ReportDetail } from "@aihot/contracts/reports";
import { FIXTURE_AT as at, fakeApi, feedItem, itemDetail, startWebServer, visit, type WebServer } from "./web-server.ts";

const item = feedItem({id:'navigation-fixture',title:'性能检查文章'});
const detail = itemDetail({id:item.id,title:item.title,originalTitle:'Fixture article'});
const topic = {
  slug: "openai", name: "OpenAI", group: "company", groupName: "公司", definition: "Fixture",
  brand: null, total: 2, poolTotal: 2, recent: 2, indexable: true, latest: null,
};
const codeSource='import json\n\nwith open("data.json") as file:\n    data = json.load(file)\n\nfor record in data:\n    print(record["title"])\n';
const readerBody=Array.from({length:30},(_,i)=>`<p>阅读段落 ${i}：先阅读文章，再查看后面的代码和图片。正文保持可读，图片和代码在需要时增强。</p>`).join('')
  +`<pre><code>${codeSource}</code></pre><pre><code>x = 1</code></pre>`
  +Array.from({length:12},(_,i)=>`<img src="/reader-image/${i}.svg" alt="正文配图 ${i}" width="640" height="360" loading="lazy">`).join('')
  +'<video controls muted preload="none" poster="/reader-image/poster.svg?mode=reading" src="/reader-image/cold.mp4" data-full-sig="fixture" aria-label="示范动图"></video>'
  +'<img src="/reader-image/tiny.svg" alt="小图标" width="16" height="16" loading="lazy"><a href="https://example.org"><img src="/reader-image/linked.svg" alt="链接图片" width="640" height="360" loading="lazy"></a>';
const report = (kind:'daily'|'weekly'|'monthly'): ReportDetail => ({kind,key:kind==='daily'?'2026-10-04':kind==='weekly'?'2026-W40':'2026-10',issueNumber:1,title:'Fixture '+kind,generatedAt:at,lead:{title:'Fixture '+kind,leadParagraph:'Fixture report'},leadItemId:null,overview:null,highlights:[],sections:[],flashes:[],cover:null,metrics:{},readingMinutes:1,prev:null,next:null,mentions:[]});
const hits: string[] = [];
let suggestionsVersion=1;
let failing='';
let ttl=60;
let web:WebServer;
let origin:string;
let chrome:Browser;
let safari:Browser;
const api=fakeApi((url,res,req)=>{
  const p=url.pathname;
  if(p==='/api/site/track')return;
  hits.push(req.url!);
  if(p===failing){res.statusCode=503;return {code:'unavailable'};}
  if(p==='/api/site/search/suggestions'||p==='/api/site/en/search/suggestions')return {
    topics:[{slug:'openai',name:'OpenAI',group:'company',aliases:['OpenAI Foundation']},{slug:'cursor',name:'Cursor',group:'company',aliases:['Grok Build']}],
    hot:[{rank:1,title:'建议版本 '+suggestionsVersion,to:'/story/fixture'}],
  };
  if(p==='/api/site/topics')return {groups:[],topics:[{slug:'openai',name:'OpenAI',group:'company',definition:'Fixture',brand:null,total:0,recent:0,indexable:false,latest:null}]};
  if (p === "/api/site/topics/openai" || p === "/api/site/en/topics/openai") {
    const page = Number(url.searchParams.get("page"));
    return { topic, modules: {}, items: [item], tagTopics: {}, page, pageCount: 2, pageSize: 1 };
  }
  if(p==='/api/site/hot')return {computedAt:at,windowHours:48,entries:[{rank:1,story:{publicId:'fixture',title:'建议版本 '+suggestionsVersion},heat:10,trend:'flat',trendPct:0,badges:[],participantCount:0,sourceCount:0,sourceNames:[],participants:[],spark:[],summary:null,latest:null,cover:null}]};
  if(p==='/api/site/timeline'){
    res.setHeader('X-Accel-Expires','@'+(Math.floor(Date.now()/1000)+ttl));
    const category=url.searchParams.get('category');
    const shown={...item,title:category?'分类 '+category:'性能检查文章'};
    if(url.searchParams.get('tag')==='long-reading'){
      const cards=Array.from({length:180},(_,i)=>({key:'long-'+i,anchorAt:i<60?at:'2026-10-03T08:00:00.000Z',item:{...item,id:'long-'+i,title:'长列表文章 '+i,summary:'用于核实深处阅读返回的固定摘要。'.repeat(3)},group:null}));
      return {filters:{channel:'all',category:null,tag:'long-reading'},cards,nextCursor:null,hot:null,dayCounts:{'2026-10-04':60,'2026-10-03':120}};
    }
    return {filters:{channel:'all',category,tag:null},cards:[{key:shown.id,anchorAt:at,item:shown,group:null}],nextCursor:null,hot:null,dayCounts:{'2026-10-04':1}};
  }
  if(p==='/api/site/pool'||p==='/api/site/en/pool'){
    const filters = { channel: 'all', category: null, tag: null, q: url.searchParams.get('q'), ...parsePoolTab(url.searchParams.get('tab')) };
    if(url.searchParams.get('q')==='OpenAI'){
      const latest=feedItem({id:'latest',title:'Latest'});
      const first=feedItem({id:'first',title:'First',timelineAt:'2026-09-05T07:00:00Z'});
      const second=feedItem({id:'second',title:'Second',timelineAt:'2026-09-05T06:00:00Z'});
      const items=filters.tab==='relevance'?[first,latest,second]:[latest,first,second];
      return {filters,items,page:1,pageCount:1,total:3,todayCount:0,freshness:at};
    }
    const page=Number(url.searchParams.get('page')||1);
    return {filters,items:[{...item,title:'全部第 '+page+' 页'}],page,pageCount:3,total:3,todayCount:1,freshness:at};
  }
  if(p==='/api/site/items/navigation-fixture')return detail;
  if(p==='/api/site/items/navigation-fixture/original')return {...detail,body:{zh:null,original:'<p>Original fixture</p>',zhKind:null,complete:true},bodyLanguage:'original'};
  if(p==='/api/site/items/reader-fixture')return {...detail,id:'reader-fixture',title:'阅读增强检查',body:{...detail.body,zh:readerBody}};
  if(p==='/api/site/items/reader-fixture/original')return {...detail,id:'reader-fixture',title:'阅读增强检查',body:{...detail.body,zh:null,original:'<p>Original reader text</p>'},bodyLanguage:'original'};
  if(p.startsWith('/api/site/items/long-'))return {...detail,id:p.split('/').at(-1),title:'长列表详情'};
  // reportNavigation (packages/backend/src/publication/reports.ts:838) titles the current month, the newest
  // three and the neighbours; an older month arrives as keys only and its titles are fetched when opened.
  const dailyIndex=[{key:'2026-10-04',issueNumber:1,title:'日报 10月4日'},{key:'2026-10-03',issueNumber:2,title:'日报 10月3日'},
    {key:'2026-10-02',issueNumber:3,title:'日报 10月2日'},{key:'2026-09-30',issueNumber:4}];
  if(p==='/api/site/reports/daily/months/2026-09')return {items:[{key:'2026-09-30',issueNumber:4,title:'九月三十日的标题'}]};
  const kind=p.match(/^\/api\/site\/reports\/(daily|weekly|monthly)\/latest-page$/)?.[1] as 'daily'|'weekly'|'monthly'|undefined;
  if(kind){const r=report(kind);return {report:r,index:kind==='daily'?dailyIndex:[{key:r.key,issueNumber:1,title:r.title}]};}
});

before(async()=>{
  // Started together; whatever started is stopped in after() even when another one failed.
  const started=await Promise.allSettled([
    startWebServer(api).then(w=>{web=w;origin=w.origin;}),
    chromium.launch({channel:'chromium'}).then(b=>{chrome=b;}),
    webkit.launch().then(b=>{safari=b;}),
  ]);
  for(const result of started)if(result.status==='rejected')throw result.reason;
});
after(async()=>{
  await chrome?.close();await safari?.close();
  await web?.stop();
});

test("WebKit can open a topic directly and turn to its archive without reloading the site", async () => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const page = await safari.newPage();
    try {
      const path = prefix + "/topics/openai";
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (message.type() === "error" && /TypeError|ReferenceError/.test(message.text())) errors.push(message.text());
      });
      await visit(page, origin + path);
      await expect(page).toHaveTitle(/OpenAI/);
      await expect(page.getByRole("heading", { level: 1, name: /OpenAI/ })).toBeVisible();
      const archive = page.locator(`main a[href="${path}/page/2"]`).first();
      const navigation = page.waitForResponse(response => new URL(response.url()).pathname === path + "/page/2.data");
      await archive.click();
      assert.equal((await navigation).status(), 200);
      await expect(page).toHaveTitle(prefix ? /Page 2/ : /第 2 页/);
      await expect(page.getByRole("link", { name: item.title, exact: true }).first()).toBeVisible();
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
});

// One engine per behaviour: WebKit for what phone readers do (iPhone Safari), Chromium for desktop-only
// pointer behaviour such as hover and mouse presses. The router and caches are the same code in both.
test('SSR list and visited query variants return offline without another read',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  try{
    await visit(page,origin+'/');
    await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();
    await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    await context.setOffline(true);
    await page.goBack();
    await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible({timeout:1500});
    await context.setOffline(false);
    await page.getByRole('button',{name:/^筛选/}).click();
    await page.getByRole('link',{name:'模型',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 ai-models',exact:true})).toBeVisible();
    await page.getByRole('button',{name:/^筛选/}).click();
    await page.getByRole('link',{name:'产品',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 ai-products',exact:true})).toBeVisible();
    await context.setOffline(true);
    await page.goBack();
    await expect(page.getByRole('link',{name:'分类 ai-models',exact:true})).toBeVisible({timeout:1500});
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href',origin+'/?category=ai-models');
  }finally{await context.close();}
});

test('hover downloads nothing, a press fetches article data once for its click, touches that move do not, and failed prefetch does not replace the current page',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  const press={button:0,pointerType:'mouse',isPrimary:true};
  try{
    await visit(page,origin+'/');
    const link=page.getByRole('link',{name:'性能检查文章',exact:true});
    const start=hits.length;
    // In one task, as a scroll moves within the hold that makes a still touch a press; two calls can be further apart.
    await link.evaluate(a=>{for(const type of ['touchstart','touchmove'])a.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true,composed:true}));});
    await page.clock.install();
    await link.hover();await page.clock.runFor(300);
    await page.getByRole('heading',{level:1}).click();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/items/')).length,0);
    await link.click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/items/')).length,1,'the click reuses the prefetch its press started');
    const fresh=await chrome.newContext();const freshPage=await fresh.newPage();
    try{
      await visit(freshPage,origin+'/');failing='/api/site/items/navigation-fixture';
      const failed=freshPage.waitForResponse(r=>r.url().includes('/items/navigation-fixture.data')&&r.status()===503);
      await freshPage.getByRole('link',{name:'性能检查文章',exact:true}).dispatchEvent('pointerdown',press);await failed;
      await expect(freshPage.getByRole('heading',{level:1})).toBeVisible();
    }finally{await fresh.close();}
  }finally{failing='';await context.close();}
});

test('readers can open an article from a homepage with a double slash and return to their filter', async () => {
  const context = await chrome.newContext();
  const page = await context.newPage();
  const home = origin + '//?category=ai-models';
  try {
    await visit(page, home);
    await expect(page).toHaveURL(home);
    const link = page.getByRole('link', { name: '分类 ai-models', exact: true });
    await link.hover();
    await page.mouse.down();
    await expect(link).toBeVisible();
    await page.mouse.up();
    await expect(page.getByText('固定正文', { exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(home);
    await expect(link).toBeVisible();
  } finally {
    await context.close();
  }
});

test('SSR all-pages and report kinds return offline with their own content',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await visit(page,origin+'/all');
    await page.locator('a[href="/all?page=2"]').first().click();
    await expect(page.getByRole('link',{name:'全部第 2 页',exact:true})).toBeVisible();
    await context.setOffline(true);await page.goBack();
    await expect(page.getByRole('link',{name:'全部第 1 页',exact:true})).toBeVisible({timeout:1500});
    await context.setOffline(false);await visit(page,origin+'/daily');
    await page.getByRole('link',{name:'周报',exact:true}).click();
    await expect(page.locator('#report-start')).toContainText('周报');
    await context.setOffline(true);await page.getByRole('link',{name:'日报',exact:true}).click();
    await expect(page.locator('#report-start')).toContainText('日报',{timeout:1500});
  }finally{await context.close();}
});

// The titles an opened past month fetched stayed in a section the next kind reused (both archives group by
// YYYY-MM), so the weekly archive drew a daily date and the page became the error boundary. The sidebar
// exists only from side (1176px), and the switch must come after the titles are on screen: an earlier one
// aborts the fetch and writes nothing.
test('a past month opened on the daily archive does not travel to the weekly page',async()=>{
  const context=await chrome.newContext({viewport:{width:1280,height:800}});const page=await context.newPage();
  try{
    await visit(page,origin+'/daily');
    await page.locator('summary').filter({hasText:'2026 年 9 月'}).click();
    await expect(page.getByText('九月三十日的标题',{exact:true})).toBeVisible();
    await page.getByRole('link',{name:'周报',exact:true}).click();
    // Before the fix this is the error boundary: "暂时无法加载" over a 500, with no masthead left at all.
    await expect(page.locator('#report-start')).toContainText('周报');
    // A fallback that simply stopped drawing a week's mark would pass the line above and still link a day;
    // the archive column must list the week itself.
    await expect(page.getByRole('navigation',{name:'周报历史'}).locator('a[href="/weekly/2026-W40"]')).toBeVisible();
  }finally{await context.close();}
});

// Relevance splits September 5 into two runs. Switching back used to leave the first one above the latest result.
test('search sorting keeps each report exactly once when relevance splits a day',async()=>{
  const page=await chrome.newPage();
  try{
    for(const base of ENGLISH?['/all','/en/all']:['/all']){
      await visit(page,origin+base+'?q=OpenAI');
      const titles=page.locator('main article h3');
      await expect(titles).toHaveText(['Latest','First','Second']);
      await page.getByRole('link',{name:/^(按相关度|Most relevant)/}).click();
      await expect(titles).toHaveText(['First','Latest','Second']);
      await page.getByRole('link',{name:/^(按时间|Newest)/}).click();
      await expect(titles).toHaveText(['Latest','First','Second']);
    }
  }finally{await page.close();}
});

// A prefetch of the newly selected link must not be mistaken for an explicit refresh of that page.
// Disable HTTP reuse here: otherwise the browser cache can hide a lost document-level result.
test('a press on a selected link preserves visited data and the next revisit starts no data request',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  await page.clock.install();
  const requests:string[]=[];
  await context.route('**/*.data*',route=>route.continue());
  page.on('request',request=>{if(request.url().includes('.data'))requests.push(request.url());});
  try{
    await visit(page,origin+'/');
    await page.getByRole('link',{name:'模型',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 ai-models',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'模型',exact:true}).dispatchEvent('pointerdown',{button:0,pointerType:'mouse',isPrimary:true});
    await page.clock.runFor(150);
    await page.getByRole('link',{name:'产品',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 ai-products',exact:true})).toBeVisible();
    await page.getByRole('link',{name:'产品',exact:true}).dispatchEvent('pointerdown',{button:0,pointerType:'mouse',isPrimary:true});
    await page.clock.runFor(150);
    const before=requests.length;
    await page.getByRole('link',{name:'模型',exact:true}).click();
    await expect(page.getByRole('link',{name:'分类 ai-models',exact:true})).toBeVisible();
    assert.deepEqual(requests.slice(before),[],'neither prefetch nor navigation may evict and reload a still-valid visited page');
  }finally{await context.close();}
});

test('a revisit never renews the original deadline; an expired read shows an error and a reload asks again',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await page.clock.install();ttl=1;
    await visit(page,origin+'/');
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    failing='/api/site/timeline';
    await page.clock.runFor(1500);
    await page.goBack();await expect(page.getByRole('heading',{name:'暂时无法加载',exact:true})).toBeVisible();
    failing='';ttl=60;
    await page.reload();await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
  }finally{ttl=60;failing='';await context.close();}
});

test('SSR freshness spent in an upstream cache is not renewed by HTML hydration',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    ttl=0;await visit(page,origin+'/');
    await page.getByRole('link',{name:'性能检查文章',exact:true}).click();await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    const start=hits.length;ttl=60;
    await page.goBack();await expect(page.getByRole('link',{name:'性能检查文章',exact:true})).toBeVisible();
    assert.equal(hits.slice(start).filter(x=>x.startsWith('/api/site/timeline')).length,1);
  }finally{ttl=60;await context.close();}
});

test('Agent tabs finish offline with matching canonical; invalid direct tabs and anchored links keep a panel',async()=>{
  const context=await chrome.newContext();const page=await context.newPage();
  try{
    await visit(page,origin+'/agent');
    await context.setOffline(true);
    await page.getByRole('tablist',{name:'接入方式'}).getByRole('tab',{selected:true}).click();
    await expect(page.locator('#agent-panel')).not.toBeEmpty();
    for(const [tab,name] of [['mcp',/^MCP/],['rss',/^RSS/],['api',/^REST API/]] as const){
      const choice=page.getByRole('tab',{name});
      // The active track was exercised above; compare navigation through every remaining track.
      if(await choice.getAttribute('aria-selected')==='true')continue;
      const target=await choice.getAttribute('href');
      await choice.click();
      await expect(page).toHaveURL(origin+target,{timeout:1500});
      await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href',origin+target);
      await expect(page.locator('#agent-panel')).toHaveAttribute('aria-labelledby','agent-tab-'+tab);
      await expect(page.locator('#agent-panel')).not.toBeEmpty();
    }
    await context.setOffline(false);
    await visit(page,origin+'/agent?tab=unknown');
    await expect(page.getByRole('tab').first()).toHaveAttribute('aria-selected','true');
    await expect(page.locator('#agent-panel')).not.toBeEmpty();
    await visit(page,origin+'/agent#agent-api-recovery');
    await expect(page.locator('#agent-api-recovery')).toBeVisible();
  }finally{await context.close();}
});

test('phone suggestions load only on opening, use one small read, retry failures and update on reopening',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});const page=await context.newPage();
  try{
    suggestionsVersion=1;await visit(page,origin+'/');
    assert.equal(hits.filter(x=>x==='/api/site/search/suggestions').length,0);
    let start=hits.length;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 1',exact:true})).toBeVisible();
    assert.deepEqual(hits.slice(start),['/api/site/search/suggestions']);
    await page.getByRole('button',{name:'取消',exact:true}).click();
    suggestionsVersion=2;start=hits.length;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 2',exact:true})).toBeVisible();
    assert.deepEqual(hits.slice(start),['/api/site/search/suggestions']);
    await page.getByRole('button',{name:'取消',exact:true}).click();
    failing='/api/site/search/suggestions';await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 2',exact:true})).not.toBeVisible();
    await page.getByRole('button',{name:'取消',exact:true}).click();failing='';suggestionsVersion=3;
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await expect(page.getByRole('link',{name:'1 建议版本 3',exact:true})).toBeVisible();
  }finally{failing='';await context.close();}
});

test("phone suggestions match exact history aliases in both languages", async () => {
  for (const prefix of ENGLISH ? ["", "/en"] : [""]) {
    const page = await safari.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await visit(page, origin + prefix + "/all");
      await page.getByRole("button", { name: prefix ? "Search" : "搜索", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const field = dialog.getByRole("searchbox");
      const link = dialog.getByRole("link", { name: /^(查看主题|Explore topic)/ });
      await field.fill("Ｇｒｏｋ－Ｂｕｉｌｄ");
      await expect(link).toHaveAttribute("href", prefix + "/topics/cursor");
      await field.fill("openai foundation");
      await expect(link).toHaveAttribute("href", prefix + "/topics/openai");
      await field.fill("foundation");
      await expect(link).toHaveCount(0);
    } finally {
      await page.close();
    }
  }
});

for (const phone of [false, true]) {
  test(`All news on ${phone ? "phone" : "desktop"}: filter, page, search, clear and reuse a view`, {
    skip: !ITEM_COPY.showScore || POOL_FIELDS.length < 2,
  }, async () => {
    const page = await (phone ? safari : chrome).newPage({ viewport: { width: phone ? 390 : 820, height: 844 } });
    page.setDefaultTimeout(5_000);
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
    const edit = async () => {
      await button(/^筛选/).click();
      if (phone) await button(/^技术方向与评分/).click();
    };
    const [a, b] = POOL_FIELDS;
    const fields = a.slug + "." + b.slug;
    const view = "time." + fields + ".55";
    try {
      await visit(page, origin + "/all?page=2");
      await edit();
      await button(b.name).click();
      await button(a.name).click();
      await button("55+").click();
      await button("查看动态").click();
      await expect(page).toHaveURL(origin + "/all?tab=" + view);
      await page.getByRole("link", { name: "下一页" }).click();
      await expect(page).toHaveURL(origin + "/all?tab=" + view + "&page=2");
      await edit();
      await button("重置").click();
      await page.getByRole("dialog", { name: /筛选动态|技术方向与评分/ }).getByRole("button", { name: "取消" }).click();
      await expect(page.getByRole("link", { name: /^取消最低评分/ })).toBeVisible();
      await expect(page.getByText("全部第 2 页")).toBeVisible();
      if (phone) await button("搜索").click();
      const query = page.getByRole(phone ? "searchbox" : "textbox", { name: "搜索标题和摘要" });
      await query.fill("OpenAI");
      await query.press("Enter");
      await page.getByRole("link", { name: /^按相关度/ }).click();
      await expect(page).toHaveURL(origin + "/all?q=OpenAI&tab=relevance." + fields + ".55");
      await page.getByRole("link", { name: "清空技术方向与评分" }).click();
      await expect(page).toHaveURL(origin + "/all?q=OpenAI&tab=relevance");
      await visit(page, origin + "/all");
      await edit();
      await button(/^沿用上次/).click();
      await expect(page).toHaveURL(origin + "/all?tab=" + view);
      await page.getByRole("link", { name: /^取消最低评分/ }).click();
      await expect(page).toHaveURL(origin + "/all?tab=time." + fields);
    } finally {
      await page.close();
    }
  });
}

test("Safari 13 can follow system colours and open and close mobile search", { timeout: 30_000 }, async () => {
  const context = await safari.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() === "error" && /TypeError|ReferenceError/.test(message.text())) errors.push(message.text());
  });
  try {
    // Safari before 14 exposes only addListener/removeListener on its media queries.
    await page.addInitScript(() => {
      const matchMedia = window.matchMedia.bind(window);
      window.matchMedia = media => {
        const query = matchMedia(media);
        Object.defineProperties(query, {
          addEventListener: { value: undefined },
          removeEventListener: { value: undefined },
        });
        return query;
      };
    });
    await visit(page, origin + "/");
    await expect(page.getByRole("link", { name: item.title, exact: true })).toBeVisible();
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await page.getByRole("button", { name: "搜索", exact: true }).click();
    const dialog = page.locator('[role="dialog"][aria-label="搜索"]');
    await expect(dialog.getByRole("searchbox")).toBeFocused();
    await page.setViewportSize({ width: 900, height: 844 });
    await expect(dialog).toHaveAttribute("inert", "");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await expect(dialog.getByRole("searchbox")).toBeFocused();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(dialog).toHaveAttribute("inert", "");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('reader enhancements wait for visible code and update only the picture that loaded',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  const scripts:string[]=[];page.on('request',r=>{if(r.url().includes('/assets/')&&r.url().includes('highlight-'))scripts.push(r.url());});
  await page.route('**/reader-image/*.svg',route=>route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="${route.request().url().endsWith('/tiny.svg')?16:640}" height="360"><rect width="640" height="360" fill="red"/></svg>`}));
  try{
    await visit(page,origin+'/items/reader-fixture');
    await expect(page.getByRole('heading',{name:'阅读增强检查',exact:true})).toBeVisible();
    await expect(page.locator('.code-block-copy')).toHaveCount(2);
    assert.deepEqual(scripts,[],'reading the introduction must not download the offscreen highlighter');
    const source=page.locator('.prose pre code').first();
    assert.equal(await source.textContent(),codeSource);
    await source.scrollIntoViewIfNeeded();
    await expect.poll(() => source.evaluate(code => {
      const plain = getComputedStyle(code).color;
      return [...code.querySelectorAll("*")].some(token =>
        token.textContent?.trim() && getComputedStyle(token).color !== plain);
    }), { message: "visible code should show syntax in a different colour" }).toBe(true);
    assert.equal(await source.textContent(),codeSource,'colouring preserves the copyable text');
    assert.equal(scripts.length,1);
    await page.locator('.code-block-copy').first().click();
    await expect(page.locator('.code-block-copy').first()).toHaveText('已复制');
    assert.equal(await page.locator('.prose pre code').nth(1).textContent(),'x = 1');
    for(let i=0;i<12;i++){
      const picture=page.locator(`.prose img[alt="正文配图 ${i}"]`);
      await picture.scrollIntoViewIfNeeded();
      await expect(picture).toHaveAttribute('role','button');
    }
    const tiny=page.locator('.prose img[alt="小图标"]');await tiny.scrollIntoViewIfNeeded();
    await expect(tiny).not.toHaveAttribute('role','button');
    await expect(page.locator('.prose a img')).not.toHaveAttribute('role','button');
    await page.getByRole('navigation',{name:'正文语言'}).getByRole('link',{name:'原文',exact:true}).click();
    await expect(page.getByText('Original reader text',{exact:true})).toBeVisible();
    assert.equal(await page.locator('.code-block-copy').count(),0);
  }finally{await context.close();}
});

test('a cold player keeps its preview when the original is too large and can be played again', async () => {
  const context = await chrome.newContext();
  const page = await context.newPage();
  let attempts = 0;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"></svg>';
  await page.route('**/reader-image/cold.mp4', route => route.fulfill({ status: 202, body: '' }));
  await page.route('**/reader-image/poster.svg?**', route => {
    if (new URL(route.request().url()).searchParams.get('mode') === 'full' && ++attempts === 1) {
      return route.fulfill({ status: 502, body: '' });
    }
    return route.fulfill({ contentType: 'image/svg+xml', body: svg });
  });
  try {
    await visit(page, origin + '/items/reader-fixture');
    const player = page.locator('video[aria-label="示范动图"]');
    await expect(page.locator('.code-block-copy')).toHaveCount(2);
    await player.evaluate(video => (video as HTMLVideoElement).play().catch(() => {}));
    await expect.poll(() => attempts).toBe(1);
    await expect.poll(() => player.evaluate(video => (video as HTMLVideoElement).error)).toBeNull();
    await player.evaluate(video => (video as HTMLVideoElement).play().catch(() => {}));
    await expect(page.locator('img[alt="示范动图"]')).toBeVisible();
    assert.equal(attempts, 2);
  } finally {
    await context.close();
  }
});

test('deep reading returns to its anchor, including folded dates',async()=>{
  const context=await safari.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  try{
    await visit(page,origin+'/?tag=long-reading');
    await expect(page.locator('[data-card-key]')).toHaveCount(180);
    // A day of another year carries its year (monthDay), so from 2027 on this fixture's day reads 2026年10月4日.
    await page.getByRole('button',{name:/^收起(?:2026年)?10月4日$/}).click();
    await expect(page.locator('[data-card-key]')).toHaveCount(120);
    await page.getByRole('link',{name:'长列表文章 160',exact:true}).scrollIntoViewIfNeeded();
    const readingCard = () => page.evaluate(() => {
      const card = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest<HTMLElement>('[data-card-key]');
      return card?.dataset.cardKey;
    });
    const before = await readingCard();
    assert.ok(before, 'a card is visible at the reading position before opening the article');
    await page.getByRole('link',{name:'长列表文章 160',exact:true}).click();
    await expect(page.getByText('固定正文',{exact:true})).toBeVisible();
    await page.goBack();
    await expect(page.locator('[data-card-key]')).toHaveCount(120);
    await expect.poll(readingCard).toBe(before);
    await expect(page.getByRole('button',{name:/^展开(?:2026年)?10月4日$/})).toBeVisible();
  }finally{await context.close();}
});
