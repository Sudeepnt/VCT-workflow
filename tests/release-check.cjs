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
  projects: [{id:'pa',name:'Monthly work',venture:'Client A',status:'Active',lead:'Sam (Jr.)',target_date:day(1)},{id:'pb',name:'Monthly work',venture:'Client B',status:'Active',target_date:day(8)},{id:'archive',name:'Archived project',status:'Completed',custom_fields:{archived:true}}],
  events: [{id:'historic',title:'Past review',venture:'Client A',project:'Monthly work',task:'Review accounts',date:day(-3),type:'Call'},{id:'spanning',title:'Workshop',date:day(-3),start:day(-3)+'T09:00:00',end:day(-2)+'T10:00:00',type:'Meeting'},{id:'next',title:'Client call',venture:'Client A',project:'Monthly work',date:day(1),start:day(1)+'T09:00:00',type:'Call'}],
  assets: [{id:'asset',name:'Sample asset',type:'Tool',status:'Approved'}],
  transactions: [{id:'txn',reference:'Sample invoice',amount:'1000',currency:'INR'}],
  app_audit_logs: [],
};
const people = [
  { id: 'owner', name: 'Sam (Jr.)', venture: 'Client B', type: 'Employee' },
  { id: 'other-person', name: 'Alex', type: 'Partner' },
  { id: 'unassigned-person', name: 'Jordan', type: 'Employee' },
];
const tasks = [
  {id:'parent',title:'Review accounts',venture:'Client A',project:'Monthly work',owner:'Sam (Jr.)',status:'Done',estimate:'4h',time_logged:'2h',priority:'High',due_date:day(-2),custom_fields:{dependency_comment:'Client A confidential text',other:'keep'}},
  {id:'child',title:'Verify documents',venture:'Client A',project:'Monthly work',owner:'Sam (Jr.)',status:'In-Progress',parent_task:'Review accounts',depends_on:['Review accounts'],due_date:today},
  {id:'other',title:'Check files',venture:'Client B',project:'Monthly work',owner:'Sam (Jr.)',status:'Pending',due_date:day(8)},
];
const documents = [
  {id:'news',title:'Final announcement',venture:'Client A',status:'Final',permission:'Internal',body:'Announcement <team>',date:today,custom_fields:{vendor:'Vendor A',include_in_news:true}},
  {id:'draft',title:'Draft announcement',venture:'Client B',project:'Monthly work',task:'Check files',status:'Draft',permission:'Internal',date:today,custom_fields:{include_in_news:true}},
  {id:'private',title:'Restricted announcement',venture:'Client B',status:'Final',permission:'Restricted',date:today,custom_fields:{include_in_news:true}},
  {id:'older',title:'Historical document',venture:'Client B',status:'Final',permission:'Internal',date:'2025-01-01'},
];
(async () => {
  const db = new PGlite();
  const browser = await chromium.launch();
  try {
    const schema = fs.readFileSync('supabase-core-schema.sql','utf8');
    for (const table of ['tasks','documents','people']) await db.exec(schema.match(new RegExp('create table if not exists public\\.'+table+' [\\s\\S]*?\\);'))[0]);
    await db.exec("create role anon; create role authenticated; create role service_role;");
    await db.exec(fs.readFileSync('supabase/migrations/20261130133343_task_comments.sql', 'utf8'));
    let commentFailure = false;
    const commentRefreshRequests = [];
    let dbWrites = 0;
    async function save(table, method, payload, id) {
      const names = Object.keys(payload);
      const fields = names.map(name => '"'+name+'"');
      const cols = fields.join(',');
      if (method==='POST') return (await db.query(`insert into ${table}(${cols}) select ${cols} from jsonb_populate_record(null::${table},$1) returning *`,[JSON.stringify(payload)])).rows;
      return (await db.query(`update ${table} set (${cols})=(select ${cols} from jsonb_populate_record(null::${table},$1)) where id=$2 returning *`,[JSON.stringify(payload),id])).rows;
    }
    for (const person of people) await save('people','POST',person);
    for (const task of tasks) await save('tasks','POST',task);
    for (const doc of documents) await save('documents','POST',doc);
    await db.exec(fs.readFileSync('supabase-task-completion.sql','utf8'));
    await db.exec(fs.readFileSync('supabase-audit-logs.sql','utf8'));
    await db.exec(fs.readFileSync('supabase/migrations/20261130142039_task_comment_actions.sql','utf8'));
    const sql = async (query, args) => (await db.query(query,args)).rows;
    async function openPage(isBaseline, viewport) {
      const page = await browser.newPage({viewport});
      page.setDefaultTimeout(4000);
      const errors=[];
      page.on('pageerror', error=>{ console.error(error.stack); errors.push(error.message); });
      await page.routeWebSocket('**/realtime/**',ws=>{
        ws.onMessage(message => {
          const m=JSON.parse(message);
          ws.send(JSON.stringify(Array.isArray(m) ? [m[0],m[1],m[2],'phx_reply',{response:{postgres_changes:[]},status:'ok'}] : {event:'phx_reply',topic:m.topic,ref:m.ref,payload:{response:{postgres_changes:[]},status:'ok'}}));
        });
      });
      const file=(name)=>isBaseline?execFileSync('git',['show',baselineRef+':'+name]):fs.readFileSync(name);
      await page.route('**/*',async route=>{
        const request=route.request();
        if (request.url().includes("/rest/v1/")) commentRefreshRequests.push({method:request.method(), url:request.url()});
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
        if (table === 'task_comments') {
          const taskId = url.searchParams.get('task_id')?.slice(3);
          if (method === 'GET') return route.fulfill({json: await sql('select * from task_comments where task_id=$1 order by created_at desc nulls last,id desc', [taskId])});
          assert.ok(['POST','PATCH'].includes(method));
          if (commentFailure) return route.fulfill({status:503,json:{message:'Temporary save failure'}});
          return route.fulfill({status:method==='POST'?201:200,json:await save(table,method,request.postDataJSON(),url.searchParams.get('id')?.slice(3))});
        }
        if (table==='tasks'||table==='documents'||table==='people') {
          if(method==='GET') return route.fulfill({json:await sql('select * from '+table+' order by created_at desc,id')});
          assert.ok(!isBaseline);
          dbWrites++;
          const result=await save(table,method,request.postDataJSON(),url.searchParams.get('id')?.slice(3));
          return route.fulfill({status:method==='POST'?201:200,json:result});
        }
        if(table==='app_audit_logs') {
          if(method==='GET') return route.fulfill({json:await sql('select * from app_audit_logs order by created_at desc')});
          return route.fulfill({status:201,json:await save(table,method,request.postDataJSON())});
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
    const summaries = await p.evaluate(() => ({
      a: getProjectLinkedSummary(data.projects.find(p=>p.id==='pa')),
      b: getProjectLinkedSummary(data.projects.find(p=>p.id==='pb')),
      event: getEventLinkedSummary({venture:'Client B',project:'Monthly work',task:'Check files'}),
    }));
    assert.equal(summaries.a.nextTaskDate.slice(0,10), today);
    assert.equal(summaries.b.nextTaskDate.slice(0,10), day(8));
    assert.equal(summaries.a.nextEventDate, day(1));
    assert.equal(summaries.b.nextEventDate, null);
    assert.equal(summaries.event.projectTargetDate, day(8));
    console.log('Dashboard summaries isolate projects with the same name across clients.');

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
    await nav(p, 'people');
    const profile = id => p.locator(`[data-open-detail="people"][data-record-id="${id}"]`);
    const personForm = p.locator('#modal');
    const formVenture = personForm.locator('[name="venture"]');
    const detailField = label => p.locator('#hero-panel .detail-field')
      .filter({ has: p.locator('.detail-field-label').getByText(label + ' :', { exact: true }) })
      .locator('.detail-field-value');
    const profileVenture = detailField('Venture');
    const savePerson = async () => {
      await personForm.getByRole('button', {name: 'Save Person'}).click();
      await p.locator('#modal.open').waitFor({state: 'detached'});
    };
    await profile('other-person').click();
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    await formVenture.selectOption('Client A');
    await savePerson();
    assert.equal((await profileVenture.innerText()).trim(), 'Client A');

    await nav(p, 'people');
    await profile('owner').click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client B', 'The second profile uses its own saved venture');
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    assert.equal(await formVenture.inputValue(), 'Client B', 'The second editor uses its own saved venture');
    await personForm.locator('[name="phone"]').fill('555-0100');
    await savePerson();
    assert.deepEqual(await sql("select venture, phone from people where id='owner'"), [{venture: 'Client B', phone: '555-0100'}]);

    await nav(p, 'people');
    await profile('other-person').click();
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    await formVenture.selectOption('Client B');
    await p.locator('#close-button').click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client A', 'Cancel does not change the displayed venture');
    await nav(p, 'people');
    await profile('unassigned-person').click();
    assert.equal((await profileVenture.innerText()).trim(), '—', 'An unassigned person does not inherit a venture');
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    assert.equal(await formVenture.inputValue(), '');
    await p.locator('#close-button').click();
    assert.equal(dbWrites, 2, 'Opening and cancelling profiles do not save records');
    assert.deepEqual(await sql("select venture from people where id='other-person'"), [{venture: 'Client A'}]);
    dbWrites = 0;
    console.log('People profiles and editors keep ventures isolated after save and cancel.');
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
    assert.equal(await field('dependency_comment').count(), 0);
    await field('status').selectOption('Done');
    await modal.getByRole('button',{name:'Save Task'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    let saved=(await sql("select * from tasks where id='child'"))[0];
    assert.ok(saved.completed_at);
    assert.deepEqual(saved.depends_on,['Review accounts']);
    assert.equal(saved.custom_fields.dependency_comment, undefined);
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
    assert.equal(await field('dependency_comment').count(),0);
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
    // Comment history survives reloads, errors, task switches, and unrelated edits.
    await nav(p,'tasks');
    await parent.locator('td').first().click();
    const comments = p.getByRole('region', {name:'Task comments'});
    await comments.getByText('Client A confidential text', {exact:true}).waitFor();
    assert.ok(await comments.getByText('Date not recorded', {exact:true}).isVisible());
    assert.ok(await p.evaluate(() => document.querySelector('.task-comments').compareDocumentPosition(document.querySelector('.detail-linked-groups')) & Node.DOCUMENT_POSITION_FOLLOWING));
    const addComment = async content => {
      await comments.getByLabel('Add a comment', {exact:true}).fill(content);
      await comments.getByRole('button',{name:'Add comment',exact:true}).click();
      await comments.locator('.task-comment-row p').getByText(content,{exact:true}).waitFor();
    };
    await addComment('Team: verify <deadline>');
    await addComment('Client: send confirmation');
    assert.deepEqual(await comments.locator('.task-comment-row p').allTextContents(),['Client: send confirmation','Team: verify <deadline>','Client A confidential text']);
    assert.equal(await comments.locator('time').count(),2);
    assert.match(await comments.locator('time').first().innerText(),/IST/);
    assert.equal(await comments.locator('deadline').count(),0);
    commentFailure = true;
    await comments.getByLabel('Add a comment',{exact:true}).fill('Unsaved draft');
    await comments.getByRole('button',{name:'Add comment',exact:true}).click();
    await comments.getByText(/Temporary save failure/).waitFor();
    assert.equal(await comments.getByLabel('Add a comment',{exact:true}).inputValue(),'Unsaved draft');
    commentFailure = false;
    await nav(p,'tasks');
    await p.locator('tr[data-record-id="other"] td').first().click();
    assert.equal(await comments.getByLabel('Add a comment',{exact:true}).inputValue(),'');
    assert.ok(!(await comments.innerText()).includes('Client A confidential text'));
    await p.reload();
    await nav(p,'tasks');
    await p.locator('tr[data-record-id="parent"] td').first().click();
    await comments.getByText('Client: send confirmation',{exact:true}).waitFor();
    assert.equal((await sql('select count(*)::int as count from task_comments'))[0].count,3);
    assert.equal((await sql("select custom_fields from tasks where id='parent'"))[0].custom_fields.other,'keep');
    assert.ok(await comments.getByRole('heading',{name:'Recorded comments',exact:true}).isVisible());
    assert.ok(await comments.getByRole('button',{name:'Refresh comments'}).locator('svg').count());
    const editedId=await comments.locator('.task-comment-row').filter({hasText:'Client: send confirmation'}).getAttribute('data-comment-id');
    const editedRow=comments.locator(`[data-comment-id="${editedId}"]`);
    await editedRow.getByRole('button',{name:'Edit comment',exact:true}).click();
    await editedRow.getByLabel('Edit comment',{exact:true}).fill('Client: confirmed <safe>');
    commentFailure=true;
    await editedRow.getByRole('button',{name:'Save comment',exact:true}).click();
    await comments.getByText(/Comment change failed/).waitFor();
    assert.equal(await editedRow.getByLabel('Edit comment',{exact:true}).inputValue(),'Client: confirmed <safe>');
    commentFailure=false;
    await editedRow.getByRole('button',{name:'Save comment',exact:true}).click();
    await editedRow.locator('[data-edit-comment-form]').waitFor({state:'detached'});
    await comments.getByText('Client: confirmed <safe>',{exact:true}).waitFor();
    const revisedRow=comments.locator('.task-comment-row').filter({hasText:'Client: confirmed <safe>'});
    assert.ok(await revisedRow.getByText(/Edited/).isVisible());
    await revisedRow.getByRole('button',{name:'Delete comment',exact:true}).click();
    await p.locator('#confirm-modal').getByRole('button',{name:'Delete',exact:true}).click();
    await comments.getByText('Client: confirmed <safe>',{exact:true}).waitFor({state:'hidden'});
    const refreshStart=commentRefreshRequests.length;
    const refreshResponse=p.waitForResponse(response => response.url().includes('/rest/v1/task_comments') && response.request().method()==='GET');
    await comments.getByRole('button',{name:'Refresh comments'}).click();
    await (await refreshResponse).finished();
    const refreshRequests=commentRefreshRequests.slice(refreshStart);
    assert.equal(refreshRequests.length,1,'Refresh fetches only comments');
    assert.equal(refreshRequests[0].method,'GET','Refresh does not write');
    assert.equal(new URL(refreshRequests[0].url).pathname,'/rest/v1/task_comments');
    assert.equal(new URL(refreshRequests[0].url).searchParams.get('task_id'),'eq.parent','Refresh is scoped to the open task');
    console.log('Comment Refresh makes one read-only database request for the open task, with no other record fetches.');
    const history=await sql("select action,actor_name,details from app_audit_logs where action like '%_comment' order by created_at");
    assert.deepEqual(history.map(h=>h.action),['add_comment','add_comment','edit_comment','delete_comment']);
    assert.equal(history[2].details.before,'Client: send confirmation');
    assert.equal(history[2].details.after,'Client: confirmed <safe>');
    assert.equal(history[3].details.before,'Client: confirmed <safe>');
    assert.ok(history.every(h=>h.actor_name==='Fixture Admin'));
    assert.equal((await sql('select count(*)::int as count from task_comments where is_deleted'))[0].count,1);
    await assert.rejects(sql("update app_audit_logs set actor_name='changed' where action='edit_comment'"),/append-only/);
    await nav(p,'audit');
    await p.getByText('Edited comment',{exact:true}).waitFor();
    await p.locator('tr').filter({hasText:'Edited comment'}).getByText('Comment history',{exact:true}).click();
    assert.ok(await p.locator('tr').filter({hasText:'Edited comment'}).getByText('Client: confirmed <safe>',{exact:true}).isVisible());
    await nav(p,'tasks');
    console.log('Comment edit/delete, preserved drafts on failure, original authors, server times and immutable Audit history passed.');
    const timings = await p.evaluate(() => {
      const date = n => { const d = new Date(getTodayKey() + 'T12:00:00'); d.setDate(d.getDate()+n); return getDateOnlyKey(d.toISOString()); };
      return [-1,0,1,7,8].map(n => ({task:getScheduleTiming('tasks',{due_date:date(n),status:'To-Do'}).label,event:getScheduleTiming('events',{date:date(n)}).label}));
    });
    assert.deepEqual(timings.map(t=>t.task),['Overdue','Due Today','Upcoming','Upcoming','Future']);
    assert.deepEqual(timings.map(t=>t.event),['Overdue','Due Today','Upcoming','Upcoming','Future']);
    assert.deepEqual(await p.locator('.timing-legend .timing-label').allTextContents(),['Overdue','Due Today','Upcoming','Future','Completed']);
    assert.equal(await p.evaluate(() => getScheduleTiming('tasks',{due_date:getTodayKey(),status:'Done'})),null);
    assert.match(await p.locator('tr[data-record-id="parent"] td').nth(columns.indexOf('Due date')).innerText(), /Completed/);
    const finishedLabels = await p.evaluate(() => {
      return ['Done','Completed','Cancelled','To-Do'].flatMap(status => [-1,0,1,8].map(offset => {
        const d = new Date(getTodayKey() + 'T12:00:00'); d.setDate(d.getDate()+offset);
        const div = document.createElement('div');
        div.innerHTML = renderCellMarkup('tasks','due_date',{status,due_date:getDateOnlyKey(d.toISOString())});
        return div.querySelector('.timing-label')?.textContent;
      }));
    });
    assert.deepEqual(finishedLabels, [...Array(8).fill('Completed'), ...Array(2).fill(['Overdue','Due Today','Upcoming','Future']).flat()]);
    assert.equal(await p.locator('tr[data-record-id="parent"] .timing-label').evaluate(el => getComputedStyle(el).color), 'rgb(22, 101, 52)');
    console.log('All task due dates tagged across completed, cancelled and active statuses; dashboard excludes finished tasks.');
    console.log('Comment history, legacy retention, task isolation, save failure, reload and all timing boundaries passed.');
    // Carry a cancelled task draft into unrelated record views.
    await nav(p, 'tasks');
    await p.getByRole('button', {name: 'Edit Verify documents'}).click();
    await field('venture').selectOption('Client B');
    await p.locator('#close-button').click();
    await nav(p, 'projects');
    await p.locator('tr[data-record-id="pa"] td').first().click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client A');
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    assert.equal(await field('venture').inputValue(), 'Client A');
    await p.locator('#close-button').click();

    await nav(p, 'documents');
    await p.locator('tr[data-record-id="draft"] td').first().click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client B', 'A document keeps the venture of its linked task');
    assert.equal((await detailField('Project').innerText()).trim(), 'Monthly work');
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    assert.equal(await field('venture').inputValue(), 'Client B');
    assert.equal(await field('task').inputValue(), 'Check files');
    const taskOptions = () => field('task').locator('option').evaluateAll(options => options.map(option => option.value));
    assert.ok(!(await taskOptions()).includes('Review accounts'), 'Task options belong to the selected venture even when project names match');
    await field('project').selectOption('');
    assert.equal(await field('task').isEnabled(), false);
    assert.deepEqual(await taskOptions(), ['']);
    await field('venture').selectOption('Client A');
    assert.equal(await field('project').inputValue(), '');
    await field('project').selectOption('Monthly work');
    assert.ok((await taskOptions()).includes('Review accounts'));
    assert.ok(!(await taskOptions()).includes('Check files'));
    assert.equal(await field('task').inputValue(), '');
    await p.locator('#close-button').click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client B');
    assert.deepEqual(await sql("select venture, project, task from documents where id='draft'"), [
      {venture: 'Client B', project: 'Monthly work', task: 'Check files'},
    ]);
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    await field('body').fill('An unrelated edit');
    await modal.getByRole('button', {name:'Save Document/Note'}).click();
    await p.locator('#modal.open').waitFor({state:'detached'});
    assert.deepEqual(await sql("select venture, project, task, body from documents where id='draft'"), [
      {venture: 'Client B', project: 'Monthly work', task: 'Check files', body: 'An unrelated edit'},
    ]);

    await nav(p, 'events');
    await p.locator('tr[data-record-id="historic"] td').first().click();
    assert.equal((await profileVenture.innerText()).trim(), 'Client A');
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    assert.equal(await field('venture').inputValue(), 'Client A');
    assert.equal(await field('task').inputValue(), 'Review accounts');
    await p.locator('#close-button').click();

    for (const [section, id] of [['assets', 'asset'], ['transactions', 'txn']]) {
      await nav(p, section);
      await p.locator(`tr[data-record-id="${id}"] td`).first().click();
      assert.equal((await profileVenture.innerText()).trim(), '—');
      await p.getByRole('button', {name: 'Edit', exact: true}).click();
      assert.equal(await field('venture').inputValue(), '');
      await p.locator('#close-button').click();
    }
    assert.equal(dbWrites, 6);
    console.log('Cancelled edits, record switching, and dependent options checked across Projects, Tasks, Documents, Events, Assets, and Transactions.');

    await nav(p,'projects');
    await p.getByRole('combobox',{name:'Filter by status'}).selectOption('Completed');
    assert.match(await p.locator('tbody').innerText(),/No records/);
    await p.locator('[data-archive-view-toggle]').first().click();
    assert.match(await p.locator('tbody').innerText(),/Archived project/);
    await nav(p,'documents');
    const vendor=p.getByLabel('Filter documents by vendor'), month=p.getByLabel('Filter documents by month');
    await vendor.selectOption('Client B');
    const year=p.getByLabel('Filter documents by year');
    assert.equal(await month.locator('option').count(),13);
    await month.selectOption('01'); await year.selectOption('2025');
    assert.deepEqual(await p.locator('tbody tr[data-record-id]').evaluateAll(rows => rows.map(r=>r.dataset.recordId)),['older']);
    await year.selectOption(today.slice(0,4));
    assert.equal(await p.locator('tbody tr[data-record-id]').count(),0);
    await month.selectOption(today.slice(5,7));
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
    const choose=p.getByRole('button',{name:'Choose a day to view events, tasks and projects'});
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
    assert.deepEqual(await p.locator('.attention-group-events .attention-card-title').allTextContents(),['Workshop']);
    assert.deepEqual(await p.locator('.attention-group-tasks .attention-card-title').allTextContents(),['Review accounts']);
    await pick(day(1));
    assert.deepEqual(await p.locator('.attention-group-projects .attention-card-title').allTextContents(),['Monthly work']);
    assert.deepEqual(await p.locator('.attention-group-events .attention-card-title').allTextContents(),['Client call']);
    assert.equal(await p.locator('.attention-group-tasks .attention-card-title').count(),0);
    await pick(day(8));
    assert.deepEqual(await p.locator('.attention-group-projects .attention-card-title').allTextContents(),['Monthly work']);
    assert.deepEqual(await p.locator('.attention-group-tasks .attention-card-title').allTextContents(),['Check files']);
    await pick(day(-12));
    assert.deepEqual(await p.locator('.attention-empty').allTextContents(),['No events scheduled for this day.','No tasks scheduled for this day.','No projects scheduled for this day.']);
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
    await nav(p, 'people');
    await profile('other-person').click();
    await p.getByRole('button', {name: 'Edit', exact: true}).click();
    await formVenture.selectOption('Client B');
    await p.locator('#close-button').click();
    await nav(p, 'people');
    await profile('unassigned-person').click();
    assert.equal((await profileVenture.innerText()).trim(), '—');
    await nav(p,'tasks');
    await p.locator('tr[data-record-id="parent"] td').first().click();
    assert.ok(await comments.getByRole('button',{name:'Add comment',exact:true}).isVisible());
    const commentBounds = await comments.boundingBox();
    assert.ok(commentBounds.x >= 0 && commentBounds.x + commentBounds.width <= 391);
    assert.deepEqual(current.errors,[]);
    console.log('Historical, multi-day and empty dates, Gantt, mobile navigation and no browser exceptions verified.');
  } finally { await browser.close(); await db.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
