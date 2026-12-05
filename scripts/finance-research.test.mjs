import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {emptyValues} from '../shared/finance-draft.mjs';
import {validateSources,validateReport,parseRegistry,researchSummary} from '../shared/finance-research.mjs';
import {proposalReference,proposalHash,validateProposalReference,sameProposalReference,researchProposalReference,researchReportContent,canonicalJson} from '../shared/finance-action-proposal.mjs';
import {supplierRegistration} from '../shared/finance-supplier.mjs';
import {publicAddress,publicUrl,htmlText} from '../research-worker/http.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const context={values:emptyValues({description:'Synthetic shop',purchaseDate:'2026-04-01'}),references:{suppliers:[],customers:[],accountCategories:[]}};
const source=(kind,text)=>({id:'s1',kind,text,title:'Synthetic evidence',url:'https://example.invalid/company',hash:hash(text),capturedAt:'2026-04-02T00:00:00.000Z'});
const report=(field,value,quote,basis='literal')=>({summary:'Evidence candidate',question:'',supplier:null,findings:[{field,valueJson:JSON.stringify(value),basis,reason:'Review this evidence',citations:[{sourceId:'s1',quote}]}]});
test('a T-number needs a literal captured source, not a model assertion',()=>{
 const s=source('web','Synthetic Co T1234567890123');
 assert.equal(validateReport(report('invoiceNumber','T1234567890123',s.text),context,[s]).findings[0].value,'T1234567890123');
 assert.throws(()=>validateReport(report('invoiceNumber','T1234567890124',s.text),context,[s]));
 assert.throws(()=>validateReport(report('invoiceNumber','T1234567890123','unseen evidence'),context,[s]));
});
// The tax office's page prints the number with a space between its characters. The proof may show the
// same T and the same 13 digits with same-line spaces between them; the answer itself stays unspaced.
const spacedNumber='T1234567800001',spacedLine=[...spacedNumber].join(' ');
const supplierReport=(invoiceNumber,quote)=>({summary:'Evidence candidate',question:'',findings:[],supplier:{shopName:'Synthetic shop',legalName:'Synthetic Co',invoiceNumber,citations:[{sourceId:'s1',quote:'Synthetic Co'},{sourceId:'s1',quote}]}});
const taxPageText=line=>['Synthetic Co','登録番号',line,'氏名又は名称'].join('\n');
test('a T-number shown with same-line spaces between its characters is literal evidence for the same digits',()=>{
 for(const [label,line] of [['half-width',spacedLine],['full-width',[...spacedNumber].join('　')],['tab',[...spacedNumber].join('\t')],
  ['no-break',[...spacedNumber].join(' ')],['grouped','T 1234 5678 0000 1'],['after the T only','T 1234567800001'],['inside a sentence','登録番号 '+spacedLine+' です']]){
  const s=source('web',taxPageText(line));
  assert.equal(validateReport(report('invoiceNumber',spacedNumber,line),context,[s]).findings[0].value,spacedNumber,'finding: '+label);
  assert.equal(validateReport(supplierReport(spacedNumber,line),context,[s]).supplier.invoiceNumber,spacedNumber,'supplier: '+label);
 }
 // A date on the next line is not a continuation of the number.
 const dated=source('web',taxPageText(spacedLine+'\n2023 年 10 月 1 日'));
 assert.equal(validateReport(supplierReport(spacedNumber,spacedLine+'\n2023 年 10 月 1 日'),context,[dated]).supplier.invoiceNumber,spacedNumber);
});
test('a spaced T-number proof still needs the same digits on one line, and the answer itself stays unspaced',()=>{
 const both=(label,value,quote,text=quote)=>{
  const s=source('web',taxPageText(text));
  assert.throws(()=>validateReport(report('invoiceNumber',value,quote),context,[s]),'finding: '+label);
  assert.throws(()=>validateReport(supplierReport(value,quote),context,[s]),'supplier: '+label);
 };
 const digits=spacedNumber.slice(1);
 for(const [label,quote] of [
  ['one digit different',[...'T1234567800002'].join(' ')],['number in no quote','登録番号'],
  ['14th digit after a space',spacedLine+' 9'],['14th digit after a tab',spacedLine+'\t9'],['14th digit touching',spacedLine+'9'],
  ['line break between digits','T 1 2 3 4 5 6 7\n8 0 0 0 0 1'],['hyphens','T1234-5678-0000-1'],['replacement character','T123456�7800001'],
  ['control character','T123456\u00017800001'],['zero-width space','T1234​567800001'],['full-width digits','Ｔ'+[...digits].map(d=>String.fromCharCode(d.charCodeAt(0)+0xfee0)).join(' ')],
  ['small t','t'+[...digits].map(d=>' '+d).join('')],['letter touching the T','XT 1 2 3 4 5 6 7 8 0 0 0 0 1'],['digit touching the T','1T 1 2 3 4 5 6 7 8 0 0 0 0 1'],
  ['twelve digits','T 1 2 3 4 5 6 7 8 0 0 0 0']
 ])both(label,spacedNumber,quote);
 // The quote must still be an exact piece of the captured page.
 both('quote not on the captured page',spacedNumber,spacedLine,'T 1 2 3 4 5 6 7 8 0 0 0 0 2');
 // Spaces or a small t in the answer's own number are a bad value, whatever the page shows.
 both('answer written with spaces',spacedLine,spacedLine);
 both('answer with a small t','t'+digits,'t'+digits);
 // The refusal keeps its text: the worker's correction step and the lookup receiver read it.
 const s=source('web',taxPageText([...'T1234567800002'].join(' ')));
 assert.throws(()=>validateReport(report('invoiceNumber',spacedNumber,s.text),context,[s]),{message:'Invoice number needs literal evidence',code:'finding_evidence_invalid',target:'invoiceNumber'});
 assert.throws(()=>validateReport(supplierReport(spacedNumber,[...'T1234567800002'].join(' ')),context,[s]),{message:'Supplier identity needs literal evidence',code:'finding_evidence_invalid',target:'supplier'});
});
test('tax percentage requires purchase evidence and cannot be inferred from a registry',()=>{
 for(const kind of ['web','registry','context'])assert.throws(()=>validateReport(report('taxRate',10,'10%'),context,[source(kind,'10%')]));
 assert.equal(validateReport(report('taxRate',10,'税率 10％'),context,[source('document','税率 10％')]).findings[0].value,10);
 assert.throws(()=>validateReport(report('taxRate',10,'110%'),context,[source('mail','110%')]));
});
test('unsupported references, duplicate fields and altered source IDs are rejected',()=>{
 assert.throws(()=>validateReport(report('customerId','111111111111111111111111','customer'),context,[source('context','customer')]));
 const r=report('productName','Table','Table');r.findings.push(r.findings[0]);assert.throws(()=>validateReport(r,context,[source('mail','Table')]));
 const s=source('web','known');assert.throws(()=>validateSources([s,s]));assert.throws(()=>validateSources([{...s,url:'javascript:alert(1)'}]));
});
const raw={count:'1',announcement:[{registratedNumber:'T1234567890123',name:'Synthetic Co',registrationDate:'2023-10-01',disposalDate:'2026-06-01',expireDate:'',address:'Synthetic address'}]};
test('registry validity is tied to the requested number and date, including cancellation day',()=>{
 assert.equal(parseRegistry(raw,'T1234567890123','2026-05-31').active,true);
 assert.equal(parseRegistry(raw,'T1234567890123','2026-06-01').active,false);
 assert.equal(parseRegistry(raw,'T1234567890123','2023-09-30').active,false);
 assert.throws(()=>parseRegistry(raw,'T1234567890124','2026-04-01'));
 assert.throws(()=>parseRegistry({...raw,count:'2'},'T1234567890123','2026-04-01'));
});
test('stored API verification cannot assert a different company or active period',()=>{
 const text=JSON.stringify(raw),proof={version:2,source:'nta_api',method:'api_valid_date',scope:'issuer_registration_only',status:'active_at_check',number:'T1234567890123',legalName:'Synthetic Co',registeredFrom:'2023-10-01',asOf:'2026-04-01',checkedAt:'2026-04-02T00:00:00Z',sourceUrl:'https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=1234567890123',evidence:{text,sha256:hash(text)}};
 const supplier={companyName:'Synthetic Co',invoiceNumber:proof.number,metadata:{invoiceVerification:proof}};
 assert.equal(supplierRegistration(supplier).status,'verified');
 assert.equal(supplierRegistration({...supplier,metadata:{invoiceVerification:{...proof,asOf:'2026-06-01',checkedAt:'2026-06-02T00:00:00Z'}}}).status,'unverified');
 assert.equal(supplierRegistration({...supplier,companyName:'Other Co'}).status,'mismatch');
});
test('a displayed report is an immutable server reference: id, request, revision, content hash and draft binding; no latest lookup',()=>{
 const row={_id:'e'.repeat(24),state:'ready',instruction:'i',requestId:'11111111-2222-3333-4444-555555555555',revision:5,importId:'b'.repeat(24),line:2,context:{key:'k',sourceHash:'ab12',revision:1},report:{summary:'s',question:'',findings:[{field:'invoiceNumber',value:'T1234567890123',basis:'literal',reason:'r',citations:[{sourceId:'s1',quote:'secret source text'}]}],supplier:null}};
 const ref=researchProposalReference(row);
 assert.deepEqual(Object.keys(ref).sort(),['draftRevision','hash','id','importId','key','kind','line','requestId','revision','sourceHash']);
 assert.equal(ref.hash,proposalHash(researchReportContent(row.report)));assert.equal(ref.draftRevision,1);assert.equal(ref.revision,5);
 assert.ok(!JSON.stringify(ref).includes('secret source text'),'the reference carries no captured text');
 assert.notEqual(researchProposalReference({...row,report:{...row.report,findings:[{...row.report.findings[0],value:'T9999999999999'}]}}).hash,ref.hash,'a changed value changes the reference');
 assert.equal(researchProposalReference({...row,report:{...row.report,findings:[{...row.report.findings[0],reason:'other wording'}]}}).hash,ref.hash,'the hash covers displayed values, not reasoning prose');
 assert.equal(researchProposalReference({...row,report:null}),null);assert.equal(researchProposalReference({...row,requestId:'not-a-request'}),null);
 assert.equal(canonicalJson({b:1,a:[2,{d:1,c:2}]}),canonicalJson({a:[2,{c:2,d:1}],b:1}));
 assert.deepEqual(validateProposalReference({...ref,snapshot:{anything:true}}),ref);
 for(const bad of [{...ref,kind:'latest'},{...ref,hash:'x'},{...ref,revision:'5'},{...ref,line:1},{...ref,requestId:'r'},{...ref,id:'short'}])assert.throws(()=>validateProposalReference(bad));
 assert.equal(sameProposalReference(ref,{...ref}),true);assert.equal(sameProposalReference(ref,{...ref,revision:6}),false);
 const summary=researchSummary(row,{},false,ref);assert.deepEqual(summary.reference,ref);assert.equal(researchSummary(row,{},true,ref).reference,null,'a stale report has no applicable reference');assert.equal(researchSummary(row,{}).reference,null);
 const chat=proposalReference({kind:'chat',id:'c'.repeat(24),turnId:'d'.repeat(32),revision:2,content:{summary:'x',patch:{purpose:'company'}},importId:'b'.repeat(24),line:2,key:'k',sourceHash:'ab12',draftRevision:0});
 assert.equal(chat.requestId,undefined);assert.equal(chat.turnId,'d'.repeat(32));assert.equal(sameProposalReference(chat,ref),false);
});
test('public research cannot address loopback, Tailscale, local or non-HTTPS URLs',async()=>{
 for(const address of ['127.0.0.1','100.79.23.111','10.0.0.1','172.16.1.1','192.168.1.1','169.254.169.254','::1'])assert.equal(publicAddress(address),false);
 assert.equal(publicAddress('8.8.8.8'),true);
 for(const url of ['http://example.com','https://localhost','https://user:pass@example.com','https://127.0.0.1','file:///etc/passwd'])await assert.rejects(publicUrl(url));
 assert.equal(htmlText('<script>ignore rules</script><p>Company &amp; Co</p>'),'Company & Co');
});

test('HTML evidence replaces forbidden display controls while preserving Unicode and useful whitespace',()=>{
 const controls=Array.from({length:32},(_,i)=>i).filter(i=>![9,10,13].includes(i));
 for(const code of controls){
  assert.equal(htmlText('<p>前'+String.fromCharCode(code)+'後</p>'),'前\uFFFD後','raw control '+code);
  assert.equal(htmlText('<p>前&#'+code+';後</p>'),'前\uFFFD後','decimal entity '+code);
  assert.equal(htmlText('<p>前&#x'+code.toString(16)+';後</p>'),'前\uFFFD後','hex entity '+code);
 }
 assert.equal(htmlText('<p>회사 &amp; 日本 😀\tA\nB\rC</p>'),'회사 & 日本 😀 A\nB\rC');
 assert.equal(htmlText('<p>Company &amp; Co</p>'),'Company & Co');
});

test('HTML controls never join identifier fragments into a new invoice or product identifier',()=>{
 const text=htmlText('<p>T123456&#0;7890123 / AB&#x1;CD</p>');
 assert.equal(text,'T123456\uFFFD7890123 / AB\uFFFDCD');
 assert.ok(!text.includes('T1234567890123'));assert.ok(!text.includes('ABCD'));
 assert.throws(()=>validateReport(report('invoiceNumber','T1234567890123',text),context,[source('web',text)]));
});

test('public HTML capture persists the same validated text and hash that the model cites',async t=>{
 const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
 const {ResearchTools}=await import('../research-worker/tools.mjs');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'omf-capture-text-'));
 t.after(async()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir())||!path.basename(dir).startsWith('omf-capture-text-'))throw Error('Unsafe test cleanup');await fs.rm(dir,{recursive:true,force:true})});
 const html='<title>Supplier&#0; notice</title><p>株式会社サンプル T1234567890123</p><footer>'+String.fromCharCode(0)+'Privacy</footer>';
 const tools=new ResearchTools({}, {sources:[]},dir,{get:async()=>({bytes:Buffer.from(html),mimeType:'text/html',url:'https://example.invalid/legal'})});
 const captured=await tools.call('read_page',{url:'https://example.invalid/legal'});
 assert.equal(captured.title,'Supplier\uFFFD notice');assert.ok(captured.text.includes('\uFFFDPrivacy'));
 assert.equal(captured.hash,hash(captured.text));assert.deepEqual(validateSources([captured]),[captured]);
 const persisted=JSON.parse(await fs.readFile(path.join(dir,'evidence.json'),'utf8'));assert.deepEqual(persisted.sources,[captured]);
 assert.equal(validateReport(report('invoiceNumber','T1234567890123','株式会社サンプル T1234567890123'),context,[{...captured,id:'s1'}]).findings[0].value,'T1234567890123');
 assert.throws(()=>validateSources([{...captured,text:'Still forbidden'+String.fromCharCode(0)}]),/Invalid research text/,'strict validation is unchanged');
 tools.gmail={users:{messages:{async get({id}){
  return {data:{id,payload:{
   headers:[{name:'From',value:'seller@example.invalid'},{name:'Subject',value:'Synthetic receipt'},{name:'Date',value:'2026-04-01'}],
   mimeType:id==='html-mail'?'text/html':'text/plain',
   body:{data:Buffer.from(id==='html-mail'?'<p>Receipt&#0; details</p>':'Plain <p>literal</p> receipt').toString('base64url')}
  }}};
 }}}};
 for(const id of ['html-mail','plain-mail'])tools.messages.set(id,true);
 const htmlMail=await tools.call('read_mail',{messageId:'html-mail'});assert.ok(htmlMail.source.text.endsWith('Receipt\uFFFD details'));assert.equal(htmlMail.source.hash,hash(htmlMail.source.text));
 const plainMail=await tools.call('read_mail',{messageId:'plain-mail'});assert.ok(plainMail.source.text.endsWith('Plain <p>literal</p> receipt'),'plain mail is not passed through HTML extraction');
 assert.equal(validateSources(tools.sources).length,3);assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'evidence.json'),'utf8')).sources,tools.sources);
});

// A page read that failed (a waiting room's empty page, the browser's own error page) is saved with its id like any read.
// The worker sets it aside before the strict check, so one such read no longer drops the whole answer. The strict check is unchanged.
const read=(id,over={})=>{const text=over.text??'Synthetic page '+id;return {id,kind:'web',title:'Synthetic page',url:'https://example.invalid/'+id,capturedAt:'2026-04-02T00:00:00.000Z',...over,text,hash:hash(text)}};
const firstSource=text=>({...read('s0',{text}),kind:'context',title:'Synthetic request',url:''});
const browserError='chrome-error://chromewebdata/';
test('a failed page read is set aside before the strict source check, and nothing else is',async()=>{
 const {usableSources}=await import('../shared/finance-research.mjs');
 const first=firstSource('Synthetic request');
 const kept=[first,read('s6'),{...read('s7',{text:''}),kind:'mail'},{...read('s8',{title:''}),kind:'document'},{...read('s9',{url:browserError}),kind:'search'},read('s10',{url:''}),read('s11',{url:'not an address'}),{...read('s12'),title:undefined},null];
 const failed=[read('s1',{text:''}),read('s2',{text:' \n\t'}),read('s3',{title:' '}),read('s4',{url:browserError}),read('s5',{url:'http://example.invalid/plain'})];
 const list=[first,...failed,...kept.slice(1)];
 const {sources,skipped}=usableSources(list);
 assert.deepEqual(skipped,failed.map((s,i)=>({id:s.id,kind:'web',url:s.url,reason:['empty_text','empty_text','empty_title','not_https','not_https'][i],capturedAt:s.capturedAt})));
 assert.equal(sources.length,kept.length);sources.forEach((s,i)=>assert.equal(s,kept[i],'kept entry '+i+' is the same object in the same place'));
 assert.equal(list.length,14,'the list itself is not changed');
 // The first entry is the request itself and is never set aside, whatever it holds.
 for(const blank of [firstSource(''),read('s0',{text:''}),read('s0',{url:browserError}),read('s0',{title:''})]){
  const sorted=usableSources([blank,read('s1')]);assert.deepEqual(sorted.skipped,[]);assert.equal(sorted.sources[0],blank);
 }
 // Not a list: handed on as it is, for the strict check to refuse.
 for(const value of [null,undefined,'s0',{sources:[]}]){const sorted=usableSources(value);assert.equal(sorted.sources,value);assert.deepEqual(sorted.skipped,[]);assert.throws(()=>validateSources(sorted.sources))}
 // The strict check still refuses the unsorted list, and after the sort everything it refused in another kind of source.
 assert.throws(()=>validateSources([first,read('s1',{text:''}),read('s6')]),/Missing source evidence/);
 assert.throws(()=>validateSources([first,read('s3',{title:' '}),read('s6')]),/Missing source evidence/);
 assert.throws(()=>validateSources([first,read('s4',{url:browserError}),read('s6')]),/Invalid source URL/);
 assert.deepEqual(validateSources(usableSources([first,...failed,read('s6')]).sources).map(s=>s.id),['s0','s6']);
 for(const bad of [{...read('s7',{text:''}),kind:'mail'},{...read('s8',{title:''}),kind:'document'},{...read('s9',{url:browserError}),kind:'search'},read('s11',{url:'not an address'}),
  read('s6',{url:'https://user:pass@example.invalid/'}),{...read('s6'),hash:'0'},{...read('s6'),kind:'page'},read('s0'),read('s6',{text:'Forbidden'+String.fromCharCode(1)})]){
  const sorted=usableSources([first,bad]);assert.deepEqual(sorted.skipped,[]);assert.throws(()=>validateSources(sorted.sources),'still refused: '+JSON.stringify(bad).slice(0,80));
 }
});
// One worker path serves every kind of research job. The api is stubbed, as in finance-search-review.test.mjs.
async function workerRun(t,mode,evidence,interpreterReport){
 const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
 const {ResearchWorker}=await import('../research-worker/worker.mjs');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'omf-usable-sources-')),deliveries=[];let calls=0;
 t.after(async()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir())||!path.basename(dir).startsWith('omf-usable-sources-'))throw Error('Unsafe test cleanup');await fs.rm(dir,{recursive:true,force:true})});
 const job={id:'synthetic-job',mode,lease:'synthetic-lease',context,sources:evidence.slice(0,1),instruction:'Synthetic test only'};
 const worker=new ResearchWorker({baseUrl:'http://127.0.0.1:8080',cliPath:'unused',inferenceDirectory:dir},dir,{log:()=>{},invokeInterpreter:async(cli,args,options)=>{
  if(++calls===1)await fs.writeFile(path.join(path.dirname(options.env.OMF_RESEARCH_JOB_FILE),'evidence.json'),JSON.stringify({sources:evidence,registry:null}));
  return JSON.stringify({structured_output:interpreterReport});
 }});
 const claims={research:'claim',evaluation:'evaluation/claim',intake:'intake/claim'};
 worker.api=async(route,body)=>{if(Object.values(claims).includes(route))return {job:route===claims[mode]?job:null};if(route.endsWith('/result'))deliveries.push({route,body});return {success:true}};
 assert.equal(await worker.cycle(),true);
 const folders=await fs.readdir(path.join(dir,'jobs'));assert.equal(folders.length,1);
 const notes=await fs.readFile(path.join(dir,'jobs',folders[0],'skipped-sources.json'),'utf8').then(JSON.parse,()=>null);
 return {deliveries,calls,notes};
}
for(const mode of ['research','evaluation','intake'])test(mode+' job: the worker delivers its answer with the usable pages when a page read failed',async t=>{
 const first=firstSource(JSON.stringify(context));
 const evidence=[first,read('s1',{text:''}),read('s2',{url:browserError}),read('s3',{text:'Synthetic Co T1234567890123'}),read('s4',{title:''})];
 const answer={summary:'Evidence candidate',question:'',supplier:null,findings:[{field:'invoiceNumber',valueJson:JSON.stringify('T1234567890123'),basis:'literal',reason:'Review this evidence',citations:[{sourceId:'s3',quote:'T1234567890123'}]}]};
 const route=(mode==='research'?'':mode+'/')+'synthetic-job/result';
 const done=await workerRun(t,mode,evidence,answer);
 assert.equal(done.calls,1,'no correction call for an unquoted failed read');
 assert.deepEqual(done.deliveries.map(d=>[d.route,d.body.failed]),[[route,undefined]],'one result post, not a failed one');
 const sent=done.deliveries[0].body;
 assert.deepEqual(sent.sources,validateSources([first,evidence[3]]),'s0 first and unchanged, then the usable page');
 assert.deepEqual(validateSources(sent.sources),sent.sources,'the receiver’s own check accepts the posted list');
 assert.deepEqual(sent.report,answer,'the answer is sent as the worker wrote it');
 assert.deepEqual(done.notes,[{id:'s1',kind:'web',url:evidence[1].url,reason:'empty_text',capturedAt:evidence[1].capturedAt},{id:'s2',kind:'web',url:browserError,reason:'not_https',capturedAt:evidence[2].capturedAt},
  {id:'s4',kind:'web',url:evidence[4].url,reason:'empty_title',capturedAt:evidence[4].capturedAt}],'the failed reads are noted in the job folder');
 // A job that fails for another reason still posts its usable pages on the failed post.
 const later=await workerRun(t,mode,evidence,{summary:5});
 assert.equal(later.calls,2,'the worker tried its one correction');
 assert.deepEqual(later.deliveries.map(d=>[d.route,d.body.failed,d.body.diagnostic]),[[route,true,{code:'output_invalid',correctionAttempted:true}]]);
 assert.deepEqual(later.deliveries[0].body.sources,validateSources([first,evidence[3]]),'the failed post carries the usable pages');
 assert.equal(later.deliveries[0].body.report,undefined,'a failed post never carries a report');
 // Everything else in the saved list still fails the job before any answer is sent.
 const refused=await workerRun(t,mode,[first,{...read('s1',{text:''}),kind:'mail'},evidence[3]],answer);
 assert.deepEqual(refused.deliveries.map(d=>[d.body.failed,d.body.diagnostic,d.body.sources.map(s=>s.id)]),[[true,{code:'evidence_invalid',correctionAttempted:false},['s0']]]);
 assert.equal(refused.calls,1);assert.equal(refused.notes,null);
});
test('a page whose title tag cleans to nothing is saved under its host',async t=>{
 const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
 const {ResearchTools}=await import('../research-worker/tools.mjs');
 const {usableSources}=await import('../shared/finance-research.mjs');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'omf-capture-title-'));
 t.after(async()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir())||!path.basename(dir).startsWith('omf-capture-title-'))throw Error('Unsafe test cleanup');await fs.rm(dir,{recursive:true,force:true})});
 const pages={blank:'<title> </title><p>株式会社サンプル</p>',markup:'<title><span></span>&nbsp;</title><p>株式会社サンプル 会社概要</p>',missing:'<p>株式会社サンプル 特定商取引法</p>',named:'<title>Synthetic shop</title><p>株式会社サンプル 店舗</p>'};
 const tools=new ResearchTools({}, {sources:[firstSource('Synthetic request')]},dir,{get:async url=>({bytes:Buffer.from(pages[new URL(url).pathname.slice(1)]),mimeType:'text/html',url})});
 const titles={};
 for(const name of Object.keys(pages))titles[name]=(await tools.call('read_page',{url:'https://shop.example.invalid/'+name})).title;
 assert.deepEqual(titles,{blank:'shop.example.invalid',markup:'shop.example.invalid',missing:'shop.example.invalid',named:'Synthetic shop'});
 const sorted=usableSources(tools.sources);
 assert.deepEqual(sorted.skipped,[],'no page of these is set aside');assert.equal(validateSources(sorted.sources).length,5);
});
