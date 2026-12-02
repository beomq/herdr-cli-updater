import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import type { AppSnapshot } from '../src/app/types';
import { reviewSnapshot, serveReviewApp } from './app-review.fixture';

let browser:Browser;
let app:Awaited<ReturnType<typeof serveReviewApp>>;
const initial=():AppSnapshot=>({...reviewSnapshot(),operations:[],catalogUpdates:[]});
beforeAll(async()=>{
  app=await serveReviewApp(initial());
  const executablePath=process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{channel:'chrome'})});
});
afterAll(async()=>{await browser?.close();await app?.close();});
const checkResponse=(page:Page)=>page.waitForResponse(response=>
  response.url().endsWith('/api/command')&&response.request().postDataJSON().command.kind==='catalog-check-all',{timeout:4000});
async function publish(page:Page,next:AppSnapshot){
  await page.evaluate(next=>new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{observer.disconnect();reject(new Error('Snapshot not rendered'));},4000);
    const observer=new MutationObserver(()=>{
      if(document.querySelector('[data-catalog-bulk]')?.getAttribute('data-bulk-revision')===String(next.revision)){
        clearTimeout(timer);observer.disconnect();resolve();
      }
    });
    observer.observe(document,{subtree:true,childList:true,attributes:true});
    void fetch('/fixture/publish',{method:'POST',body:JSON.stringify({...next,catalogBulk:{id:'observed',revision:next.revision,stage:'completed',items:[]}})});
  }),next);
}

test('entry checks once, snapshot changes do not repeat it, and manual and later entry checks remain available',async()=>{
  const model=initial();app.reset(model);const page=await browser.newPage();
  try{
    const entered=checkResponse(page);await page.goto(app.url);await entered;await app.connected();
    expect(app.commands).toEqual([{kind:'catalog-check-all'}]);
    await publish(page,{...model,revision:2});
    expect(app.commands).toHaveLength(1);
    const manual=checkResponse(page);await page.locator('[data-action="catalog-check-all"]').click();await manual;
    expect(app.commands).toEqual([{kind:'catalog-check-all'},{kind:'catalog-check-all'}]);
    await publish(page,{...model,revision:3});
    await page.locator('nav [data-view="history"]').click();
    const reentered=checkResponse(page);await page.locator('nav [data-view="updates"]').click();await reentered;
    expect(app.commands).toEqual(Array.from({length:3},()=>({kind:'catalog-check-all'})));
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
  }finally{await page.close();}
},15000);

for(const deferred of ['connection','operation'] as const)test(`entry waits for ${deferred} readiness without losing its one check`,async()=>{
  const model=initial();
  const blocked:AppSnapshot=deferred==='connection'?{...model,service:'connecting'}:
    {...model,catalogUpdates:reviewSnapshot().catalogUpdates??[]};
  app.reset(blocked);const page=await browser.newPage();
  try{
    await page.goto(app.url);await page.locator('[data-catalog-id="codex"]').waitFor();await app.connected();
    expect(app.commands).toEqual([]);
    const entered=checkResponse(page);await publish(page,{...model,revision:2});await entered;
    expect(app.commands).toEqual([{kind:'catalog-check-all'}]);
    await publish(page,{...model,revision:3,serverInstance:'reconnected'});
    expect(app.commands).toHaveLength(1);
  }finally{await page.close();}
},10000);

test('a refused entry check is not replayed by snapshots and can be retried manually',async()=>{
  const model=initial();app.reset(model);app.fail('operation_in_progress');
  const page=await browser.newPage();
  try{
    const entered=checkResponse(page);await page.goto(app.url);
    expect((await entered).status()).toBe(409);await app.connected();
    await publish(page,{...model,revision:2});
    expect(app.commands).toEqual([{kind:'catalog-check-all'}]);
    const retry=checkResponse(page);await page.locator('[data-action="catalog-check-all"]').click();await retry;
    expect(app.commands).toEqual([{kind:'catalog-check-all'},{kind:'catalog-check-all'}]);
  }finally{await page.close();}
},10000);
