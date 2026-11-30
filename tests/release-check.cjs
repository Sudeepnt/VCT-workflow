const fs = require('node:fs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright-core');
const { PGlite } = require('@electric-sql/pglite');
const base = 'http://vct-release.fixture/';
const baselineRef = process.env.VCT_BASE_REF;
const today = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Kolkata', year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const day = n => new Date(Date.parse(today)+n*86400000).toISOString().slice(0,10);
const fixture = {
  admin_users: [{id:'admin',name:'Fixture Admin',role:'Admin',status:'Active',password:'fixture-login-secret',venture_scope:'All ventures',table_access:['documents','tasks','projects'],created_at:today}],
  app_form_configs: [{key:'default',config:{version:1,tables:[{key:'tasks',fields:[{name:'status',options:['To-Do','In-Progress','Done','Pending']}]}]}}],
  ventures: [{id:'a',name:'Client A',type:'Client'},{id:'b',name:'Client B',type:'Vendor'}],
  people: [{id:'owner',name:'Sam (Jr.)',venture:'Client B',type:'Employee'}],
  projects: [{id:'pa',name:'Monthly work',venture:'Client A',status:'Active',lead:'Sam (Jr.)',target_date:day(1)},{id:'pb',name:'Monthly work',venture:'Client B',status:'Active',target_date:day(8)},{id:'archive',name:'Archived project',status:'Completed',custom_fields:{archived:true}}],
  events: [{id:'historic',title:'Past review',date:day(-3),type:'Call'},{id:'spanning',title:'Workshop',date:day(-3),start:day(-3)+'T09:00:00',end:day(-2)+'T10:00:00',type:'Meeting'},{id:'next',title:'Client call',date:day(1),start:day(1)+'T09:00:00',type:'Call'}],
  assets: [{id:'asset',name:'Sample asset',type:'Tool',status:'Approved'}],
  transactions: [{id:'txn',reference:'Sample invoice',amount:'1000',currency:'INR'}],
  app_audit_logs: [],
};
const tasks = [
  {id:'parent',title:'Review accounts',venture:'Client A',project:'Monthly work',owner:'Sam (Jr.)',status:'Done',estimate:'4h',time_logged:'2h',priority:'High',due_date:day(-2),custom_fields:{dependency_comment:'Client A confidential text',other:'keep'}},
  {id:'child',title:'Verify documents',venture:'Client A',project:'Monthly work',owner:'Sam (Jr.)',status:'In-Progress',parent_task:'Review accounts',depends_on:['Review accounts'],due_date:today},
  {id:'other',title:'Check files',venture:'Client B',project:'Monthly work',owner:'Sam (Jr.)',status:'Pending',due_date:day(8)},
];
const documents = [
  {id:'news',title:'Final announcement',venture:'Client A',status:'Final',permission:'Internal',body:'Announcement <team>',date:today,custom_fields:{vendor:'Vendor A',include_in_news:true}},
  {id:'draft',title:'Draft announcement',venture:'Client B',status:'Draft',permission:'Internal',date:today,custom_fields:{include_in_news:true}},
  {id:'private',title:'Restricted announcement',venture:'Client B',status:'Final',permission:'Restricted',date:today,custom_fields:{include_in_news:true}},
  {id:'older',title:'Historical document',venture:'Client B',status:'Final',permission:'Internal',date:'2025-01-01'},
];
(async () => {
  const db = new PGlite();
  const browser = await chromium.launch();
  try {
    const schema = fs.readFileSync('supabase-core-schema.sql','utf8');
    for (const table of ['tasks','documents']) await db.exec(schema.match(new RegExp('create table if not exists public\\.'+table+' [\\s\\S]*?\\);'))[0]);
    let dbWrites = 0;
    async function save(table, method, payload, id) {
      const names = Object.keys(payload);
      const fields = names.map(name => '"'+name+'"');
      const cols = fields.join(',');
      if (method==='POST') return (await db.query(`insert into ${table}(${cols}) select ${cols} from jsonb_populate_record(null::${table},$1) returning *`,[JSON.stringify(payload)])).rows;
      return (await db.query(`update ${table} set (${cols})=(select ${cols} from jsonb_populate_record(null::${table},$1)) where id=$2 returning *`,[JSON.stringify(payload),id])).rows;
    }
    for (const task of tasks) await save('tasks','POST',task);
    for (const doc of documents) await save('documents','POST',doc);
    await db.exec(fs.readFileSync('supabase-task-completion.sql','utf8'));
    const sql = async (query, args) => (await db.query(query,args)).rows;
    async function openPage(isBaseline, viewport) {
      const page = await browser.newPage({viewport});
      page.setDefaultTimeout(4000);
      const errors=[];
      page.on('pageerror', error=>errors.push(error.message));
      await page.routeWebSocket('**/realtime/**',ws=>{
        ws.onMessage(message => {
          const m=JSON.parse(message);
          ws.send(JSON.stringify({event:'phx_reply',topic:m.topic,ref:m.ref,payload:{response:{postgres_changes:[]},status:'ok'}}));
        });
      });
      const file=(name)=>isBaseline?execFileSync('git',['show',baselineRef+':'+name]):fs.readFileSync(name);
      await page.route('**/*',async route=>{
        const request=route.request();
        const url=new URL(request.url()), path=url.pathname;
        if (url.hostname==='cdn.jsdelivr.net') return route.fulfill({contentType:'text/javascript',body:fs.readFileSync('node_modules/@supabase/supabase-js/dist/umd/supabase.js')});
        if (!url.href.startsWith(base)) throw Error('Unexpected network request');
        if (path==='/') return route.fulfill({contentType:'text/html',body:file('index.html')});
        if (path==='/config.js') return route.fulfill({contentType:'text/javascript',body:`window.WORKFLOW_CONFIG={supabaseUrl:'${base}',supabasePublishableKey:'fixture-key'};`});
        if (path==='/app.js') return route.fulfill({contentType:'text/javascript',body:file('app.js')});
        if (path==='/styles.css') return route.fulfill({contentType:'text/css',body:file('styles.css')});
        if (path.endsWith('.avif')) return route.fulfill({contentType:'image/avif',body:fs.readFileSync(path.slice(1))});
        if (path.startsWith('/rest/v1/rpc/')) return route.fulfill({json:path.includes('keepalive')?true:[]});
        const table=path.split('/').pop(), method=request.method();
        if (table==='tasks'||table==='documents') {
          if(method==='GET') return route.fulfill({json:await sql('select * from '+table+' order by created_at desc,id')});
          assert.ok(!isBaseline);
          dbWrites++;
          const result=await save(table,method,request.postDataJSON(),url.searchParams.get('id')?.slice(3));
          return route.fulfill({status:method==='POST'?201:200,json:result});
        }
        assert.ok(table in fixture,table);
        if(method==='POST') {
          assert.equal(table,'app_audit_logs');
          return route.fulfill({status:201,json:[]});
        }
        return route.fulfill({json:fixture[table]});
      });
      await page.goto(base);
      await page.locator('#login-password').fill('fixture-login-secret');
      await page.getByRole('button',{name:'Login',exact:true}).click();
      await page.locator('body.app-authenticated').waitFor();
      return {page, errors};
    }
    const byNav = (page, section) => page.locator(`[data-sidebar-key="${section}"]`);
    const nav = async (page,section) => {
      if (await page.locator('#mobile-nav-button').isVisible()) await page.locator('#mobile-nav-button').click();
      await byNav(page,section).click();
    };
    const current = await openPage(false,{width:1400,height:920});
    const p = current.page;
    if (baselineRef) {
      const baseline = await openPage(true,{width:1400,height:920});
      for(const section of ['ventures','people','assets','transactions','admin','audit']){
        await nav(baseline.page,section); await nav(p,section);
        if (section === 'admin') {
          for (const page of [p, baseline.page]) {
            await page.getByText('Loading users from Supabase...').waitFor({state:'hidden'});
          }
        }
        assert.equal(await p.locator('#hero-panel').innerText(),await baseline.page.locator('#hero-panel').innerText(),section);
      }
      assert.deepEqual(baseline.errors,[]);
      console.log('Baseline comparison passed for Ventures, People, Assets, Transactions, Admin, and Audit.');
    }
    await nav(p,'tasks');
    const parent = p.locator('[data-record-id="parent"].task-parent-row');
    const columns = await p.locator('thead th').allTextContents();
    const cells = await parent.locator('td').allTextContents();
    assert.equal(cells[columns.indexOf('Owner')].trim(),'Sam (Jr.)');
    assert.equal(cells[columns.indexOf('Entity')].trim(),'Client B');
    assert.equal(cells[columns.indexOf('Completed At')].trim(),'Not recorded');
    const status=p.getByRole('combobox',{name:'Filter by status'});
    await status.selectOption('In-Progress');
    assert.deepEqual(await p.locator('tbody tr[data-record-id]').evaluateAll(rs=>rs.map(r=>r.dataset.recordId)),['child']);
    await p.locator('#records-search').fill('does not exist');
    assert.match(await p.locator('tbody').innerText(),/No records/);
    await p.locator('#records-search').clear();
    await p.getByRole('button',{name:'Edit Verify documents'}).click();
    const modal=p.locator('#modal');
    const field = n => modal.locator(`[name="${n}"]`);
    assert.equal(await field('owner').inputValue(),'Sam (Jr.)');
    await field('dependency_comment').fill('Team: verify\nClient: confirm <deadline>');
    await field('status').selectOption('Done');
    await modal.getByRole('button',{name:'Save Task'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    let saved=(await sql("select * from tasks where id='child'"))[0];
    assert.ok(saved.completed_at);
    assert.deepEqual(saved.depends_on,['Review accounts']);
    assert.equal(saved.custom_fields.dependency_comment,'Team: verify\nClient: confirm <deadline>');
    const firstCompletion=saved.completed_at.toISOString();
    await status.selectOption('all');
    await p.getByRole('button',{name:'Edit Verify documents'}).click();
    assert.match(await modal.innerText(),/Completed At:.*IST/);
    await field('priority').selectOption('High');
    await modal.getByRole('button',{name:'Save Task'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    assert.equal((await sql("select completed_at from tasks where id='child'"))[0].completed_at.toISOString(),firstCompletion);
    for (const [nextStatus, completed] of [['In-Progress', false], ['Done', true]]) {
      await p.getByRole('button',{name:'Edit Verify documents'}).click();
      await field('status').selectOption(nextStatus);
      await modal.getByRole('button',{name:'Save Task'}).click();
      await p.locator('#modal.open').waitFor({state:'detached'});
      const { completed_at } = (await sql("select completed_at from tasks where id='child'"))[0];
      assert.equal(Boolean(completed_at),completed);
      if (completed) assert.ok(Number(completed_at) > Date.parse(firstCompletion));
    }
    await parent.getByRole('button',{name:'Copy',exact:true}).click();
    assert.equal(await field('owner').inputValue(),'');
    assert.equal(await field('dependency_comment').inputValue(),'');
    await field('venture').selectOption('Client B');
    await field('project').selectOption('Monthly work');
    await field('owner').selectOption('Sam (Jr.)');
    assert.equal(await field('title').inputValue(),'Review accounts (Client B)');
    await modal.getByRole('button',{name:'Create Task'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    const copy=(await sql("select * from tasks where title='Review accounts (Client B)'"))[0];
    assert.deepEqual([copy.venture,copy.project,copy.priority,copy.estimate,copy.status,copy.time_logged,copy.completed_at],['Client B','Monthly work','High','4h','To-Do',null,null]);
    assert.deepEqual(copy.depends_on,[]);
    assert.equal((await sql("select custom_fields from tasks where id='parent'"))[0].custom_fields.other,'keep');
    const links=await p.evaluate(id=>({projects:getRecordConnections('tasks',data.tasks.find(t=>t.id===id)).flatMap(g=>g.items).filter(i=>i.tableKey==='projects').map(i=>i.id),target:getTaskLinkedSummary(data.tasks.find(t=>t.id===id)).projectTargetDate}),copy.id);
    assert.deepEqual(links,{projects:['pb'],target:day(8)});
    await p.locator(`tr[data-record-id="${copy.id}"] td`).first().click();
    await p.getByRole('button',{name:'Copy task',exact:true}).click();
    await p.locator('#close-button').click();
    assert.equal(dbWrites,5);
    console.log('Task completion, status/search, dependency comment, and cross-client copy passed through the real save flow and SQL trigger.');
    await nav(p,'projects');
    await p.getByRole('combobox',{name:'Filter by status'}).selectOption('Completed');
    assert.match(await p.locator('tbody').innerText(),/No records/);
    await p.locator('[data-archive-view-toggle]').first().click();
    assert.match(await p.locator('tbody').innerText(),/Archived project/);
    await nav(p,'documents');
    const vendor=p.getByLabel('Filter documents by vendor'), month=p.getByLabel('Filter documents by month');
    await vendor.selectOption('Client B');await month.selectOption(today.slice(0,7));
    assert.equal(await p.locator('tbody tr[data-record-id]').count(),2);
    await p.locator('#records-status-filter').selectOption('Draft');
    assert.match(await p.locator('tbody').innerText(),/Draft announcement/);
    await nav(p,'news');
    assert.deepEqual(await p.locator('.resource-entry h3').allTextContents(),['Final announcement']);
    assert.equal(await p.locator('.update-body').innerText(),'Announcement <team>');
    const visibility = await p.evaluate(() => {
      const user = state.currentUser;
      const announcement = data.documents.find(doc => doc.id === 'news');
      return [
        isVisibleUpdate(announcement, {...user, venture_scope:'Client B'}),
        isVisibleUpdate(announcement, {...user, role:'Client'}),
        isVisibleUpdate({...announcement, permission:'Client-visible'}, {...user, role:'Client'}),
        isVisibleUpdate(announcement, {...user, table_access:[]}),
      ];
    });
    assert.deepEqual(visibility,[false,false,true,false]);
    await p.getByRole('button',{name:'New update'}).click();
    assert.equal(await field('include_in_news').isChecked(),true);
    await field('title').fill('Release note');
    await field('venture').selectOption('Client A');
    await field('status').selectOption('Final');
    await field('permission').selectOption('Internal');
    await field('body').fill('A new workflow is available.');
    await modal.getByRole('button',{name:'Create Document/Note'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    await p.locator('.resource-entry').getByText('Release note',{exact:true}).waitFor();
    await nav(p,'documents');
    await vendor.selectOption('');
    await p.locator('#records-status-filter').selectOption('all');
    await p.getByRole('button',{name:'Edit Release note'}).click();
    await field('include_in_news').uncheck();
    await modal.getByRole('button',{name:'Save Document/Note'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    await nav(p,'news');
    assert.deepEqual(await p.locator('.resource-entry h3').allTextContents(),['Final announcement']);
    await nav(p,'help');
    await p.getByText('How do I report a glitch?').click();
    assert.ok(await p.getByText(/Give your workspace administrator/).isVisible());
    console.log('Project archive/status, combined document filters, News and Help passed.');
    await nav(p,'dashboard');
    const choose=p.getByRole('button',{name:'Choose a day to view its events'});
    const pick=async date=>{
      await choose.click();
      const picker=p.locator('.dashboard-date-picker');
      await picker.getByLabel('Year',{exact:true}).fill(date.slice(0,4));
      await picker.getByLabel('Month',{exact:true}).selectOption(date.slice(5,7));
      await picker.locator(`[data-date-select="${date}"]`).click();
    };
    await pick(day(-3));
    assert.deepEqual(await p.locator('.attention-card-title').allTextContents(),['Past review','Workshop']);
    await pick(day(-2));
    assert.deepEqual(await p.locator('.attention-card-title').allTextContents(),['Workshop']);
    await pick(day(-12));
    assert.equal(await p.locator('.attention-empty').innerText(),'No events scheduled for this day.');
    await p.getByRole('button',{name:'Show upcoming'}).click();
    assert.ok(await p.locator('#hero-panel').getByText('Client call',{exact:true}).isVisible());
    assert.ok(await p.getByText('Upcoming Tasks',{exact:true}).isVisible());
    await nav(p,'gantt');
    assert.ok(await p.locator('.gantt-canvas-bar-event').count());
    await p.setViewportSize({width:390,height:850});
    await nav(p,'dashboard');
    await choose.click();
    const bounds=await p.locator('.dashboard-date-picker [data-date-picker]').boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=391, JSON.stringify(bounds));
    await p.keyboard.press('Escape');
    await nav(p,'tasks');
    assert.ok(await p.getByRole('combobox',{name:'Filter by status'}).isVisible());
    await nav(p,'documents');
    assert.ok(await p.getByLabel('Filter documents by month').isVisible());
    assert.deepEqual(current.errors,[]);
    console.log('Historical, multi-day and empty dates, Gantt, mobile navigation and no browser exceptions verified.');
  } finally { await browser.close(); await db.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
