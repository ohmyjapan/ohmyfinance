// Saved-record consultation (plan omf-navi-agent-selection-20261022, docs/navi-selected-records.md) and the request identity and
// uncertain-send recovery of New chat (plan omf-navi-agent-pending-exit-20261023: native group `request`, Chrome groups `gui-pending`
// and `gui-received`). Runs the owned integration (its
// own MongoMemoryServer, the built app on loopback, installed Chrome, synthetic people/companies/records, simulated worker claims and
// replies) against this tree's build, then against a packaged copy of that build (positive control: every group must pass) and the same
// copy with one meaningful defect at a time in its compiled server chunks or client assets (each must fail at its own named assertion;
// a defect leg runs the shared setup plus the groups that hold that assertion). An anchor that is missing or not unique is a setup
// failure and never counts as detection. An edited client asset also gets its recorded size in the copy's static asset manifest. No
// model, provider, mail, bank, Slack or production calls; a missing build is a named failure and grants no coverage; a fixture with no
// recorded defects cannot pass. OMF_NAVI_SELECTION_MAIN_ONLY=1 is a diagnostic: it runs only the legs named in
// OMF_NAVI_SELECTION_DEBUG_GROUPS (';' between legs, ',' between groups, empty = every group) and always reports a failure, so it can
// never grant coverage.
// Run ONLY through the hub verifier: node scripts/zoomer-verify.mjs --run-fixture omf-navi-selection.mjs --cwd <worktree>
import {execFile} from 'node:child_process';
import {cp,mkdir,readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
export const timeoutMs=7200000;
const EXPECTED=9;
// A leg's screenshots (OMF_NAVI_SELECTION_SCREENSHOTS) go to their own sub-folder; a leg without a name takes none.
const shotsFor=name=>process.env.OMF_NAVI_SELECTION_SCREENSHOTS&&name?path.join(process.env.OMF_NAVI_SELECTION_SCREENSHOTS,name):'';
const run=(app,only='',name='')=>new Promise(resolve=>{const started=Date.now();execFile(process.execPath,[path.join(root,'scripts/finance-navi-selection-integration.cjs')],{cwd:root,windowsHide:true,env:{...process.env,MONGO_URI:'',MONGODB_URI:'',NUXT_MONGO_URI:'',OMF_NAVI_SELECTION_APP_ROOT:app,OMF_NAVI_SELECTION_ONLY:only,OMF_NAVI_SELECTION_SCREENSHOTS:shotsFor(name)},timeout:2700000,maxBuffer:32*1024*1024},(e,stdout,stderr)=>resolve({code:e?e.code??1:0,signal:e?.signal||null,text:stdout+stderr,ms:Date.now()-started}))});
const groupsOf=text=>Number((text.match(/(\d+) Navi selection groups passed/)||[])[1]||0);
const lineJson=(text,tag)=>{const line=text.split(/\r?\n/).filter(l=>l.startsWith(tag+' ')).at(-1);try{return line?JSON.parse(line.slice(tag.length+1)):null}catch{return null}};
const summaryOf=text=>lineJson(text,'SUMMARY'),timingOf=text=>lineJson(text,'TIMING');
const failuresOf=text=>text.split(/\r?\n/).filter(l=>l.startsWith('FAIL ')).map(l=>l.slice(0,500));
const failureOf=text=>((text.match(/AssertionError[^\n]*/)||[])[0]||failuresOf(text)[0]||text.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')).slice(0,500);
// Each defect: the groups its leg runs, compiled anchors (each must occur exactly once, in exactly one compiled file of its kind),
// their replacements, and the assertion the integration must then fail with. Client anchors carry the minified names of the current
// build (refreshed with it); after a rebuild that renames them they fail as a setup error, never as a detection or a pass.
// 2026-10-23 (plan omf-navi-agent-replay-20261022): the invoices page (responsive fold) and the conversation/panel chunk (owner and
// purchase request fold) were re-minified; the sixteen anchors of editor-keeps-pointer, page-delete-ignored, no-live-view,
// context-view-reset, focus-not-returned, close-scrolls, missing-pending-kept, any-error-releases, unknown-retry-releases,
// empty-new-chat-disabled (the company New chat button), fenced-pending-kept, fenced-text-cleared, received-clears-edited,
// received-history-hidden, reset-identity-not-frozen and other-pending-resolved carry the current minified names with the same edits
// (refreshed, not new faults; each anchor unique in the combined 885517d build). received-history-hidden now drops only the call that
// shows the archived result, as before; the owner workspace's own action step beside it is left as built.
// 2026-11-01: refresh client literals for the retained b456fc7 runtime build. Keep every named fault and browser assertion;
// calendar-token-compare now calls this build's actual user store (y), rather than the unrelated date-padding helper (d).
// Build 2: use the current compiled invoice editor and company conversation names for the same sixteen client defects.
export const DEFECTS=[
 // Server: a budget or recurring pointer accepted on any page.
 {name:'budget-any-page',only:'target',assertion:'selection:budget-page-only',kind:'server',edits:[['if (input.page !== "budgets") fail(400, "Choose a budget");','']]},
 {name:'recurring-any-page',only:'target',assertion:'selection:recurring-page-only',kind:'server',edits:[['if (input.page !== "recurring") fail(400, "Choose a recurring payment");','']]},
 // Server: the pointer is not checked through the company's scoped native reader (another company's record is queued).
 {name:'budget-unscoped',only:'target',assertion:'selection:budget-foreign-refused',kind:'server',edits:[['if (!await getCompanyBudget(organizationId, target.budgetId)) fail(404, "Budget not found");','']]},
 {name:'recurring-unscoped',only:'target',assertion:'selection:recurring-foreign-refused',kind:'server',edits:[['if (!await getRecurringPaymentById(organizationId, target.recurringPaymentId)) fail(404, "Recurring payment not found");','']]},
 // Server: a missing selected record is refused without its mark (the client cannot tell it from other refusals).
 {name:'missing-unmarked',only:'target',assertion:'selection:missing-marked',kind:'server',edits:[['selectedRecordMissing: true } });','selectedRecordMissing: false } });']]},
 // Composable: an actor/company change does not clear the old pointer (it is reinterpreted on the way back).
 {name:'identity-not-cleared',only:'gui-lifecycle',assertion:'gui:switch-back-no-reinterpretation',kind:'client',edits:[['b(a,()=>d()),b(()=>n.companyResourceSequence','b(a,()=>{}),b(()=>n.companyResourceSequence']]},
 // Composable: a same-identity token refresh counts as an identity change and clears the selection.
 {name:'refresh-clears',only:'gui-lifecycle',assertion:'gui:refresh-keeps-selection',kind:'client',edits:[['String(e.userId)+"|"+String(e.organizationId):""','String(e.userId)+"|"+String(e.organizationId)+r.token:""']]},
 // Composable: unmount clears whatever pointer is there (the newer mapping page publication is erased).
 {name:'unmount-clears-any',only:'gui-lifecycle',assertion:'gui:newer-publisher-kept',kind:'client',edits:[['A(d),{consult:k','A(()=>{n.pageSelection=null}),{consult:k']]},
 // Composable: rows shown for the previous actor/company stay consultable as the new company's records.
 {name:'stale-rows-consult',only:'gui-lifecycle',assertion:'gui:stale-rows-not-published',kind:'client',edits:[['f=m(()=>!!a.value&&p.value===a.value&&','f=m(()=>!!a.value&&']]},
 // Composable: only the first list load is acknowledged (the original permanent hold): a legitimate reload for the new company stays unconsultable.
 {name:'sticky-row-hold',only:'gui-lifecycle',assertion:'gui:refreshed-rows-consultable',kind:'client',edits:[['function I(e){e&&e===a.value&&(p.value=e)}','function I(e){e&&e===a.value&&!p.value&&(p.value=e)}']]},
 // Retired 2026-10-23 with the calendar store guard (not counted): ack-any-identity, the composable acknowledging whatever identity is
 // current instead of the load's own (anchor 'function I(e){e&&e===a.value&&(p.value=e)}' -> 'function I(e){a.value&&(p.value=a.value)}').
 // Added after the original 20 faults, it was detected in full-03 and full-04 at gui:delayed-old-response-not-acknowledged only because the
 // calendar store then wrote a stale company-A reply and the page asked to acknowledge it. Now every native loaded() caller passes the
 // identity it is still in (invoices and budgets compare the request's claims with the current ones, recurring compares loading(), the
 // calendar acknowledges only a read the store applied), so the mutant is identical on every reachable path. Replaced by
 // calendar-guard-removed (the real pre-assignment condition), caught by the new native ordering assertion.
 // Invoices page: opening an editor keeps the consulted pointer.
 {name:'editor-keeps-pointer',only:'gui-lifecycle',assertion:'gui:editor-clears',kind:'client',edits:[["ae=async t=>{R.clear(),P.value=\"\",M.value=\"\",t?(S.value=t,","ae=async t=>{P.value=\"\",M.value=\"\",t?(S.value=t,"]]},
 // Composable: any deletion signal of the same kind clears the pointer (another record's deletion included).
 {name:'delete-any-id',only:'gui-delete',assertion:'gui:other-delete-keeps',kind:'client',edits:[['e.id===t[s]&&e.actorId===t.actorId','e.actorId===t.actorId']]},
 // Composable: a done Navi deletion of the consulted record leaves its pointer (the next send carries a removed id).
 {name:'delete-ignored',only:'gui-delete',assertion:'gui:matched-delete-clears',kind:'client',edits:[['e.organizationId===t.organizationId&&(n.pageSelection=null)}','e.organizationId===t.organizationId&&!1}']]},
 // Invoices page: its own successful native delete leaves the pointer.
 {name:'page-delete-ignored',only:'gui-delete',assertion:'gui:page-delete-clears',kind:'client',edits:[["R.deleted(t),N()","N()"]]},
 // Conversation: an explicit consultation does not leave History/Memory.
 // 2026-10-23 (plan omf-navi-agent-pending-exit-20261023): the conversation and panel chunk was re-minified by this fold's own
 // AssistantConversation.vue change; these seven anchors carry the new minified names with the same edits (refreshed, not new faults).
 {name:'no-live-view',only:'gui-view',assertion:'gui:history-consult-live-chat',kind:'client',edits:[["te(()=>d.consultation,i=>{i&&b.company&&!Ue&&(g.value=\"chat\",f.value=null)})","te(()=>d.consultation,i=>{})"]]},
 // Conversation: the live view follows the recomputed context instead of the publication (an ordinary page change resets History).
 {name:'context-view-reset',only:'gui-view',assertion:'gui:page-change-keeps-history',kind:'client',edits:[["te(()=>d.consultation,i=>{","te(()=>d.context,i=>{"]]},
 // Panel: the initiating action is not remembered (close returns focus to the launcher instead of the row).
 {name:'focus-not-returned',only:'gui-view',assertion:'gui:focus-returns-to-row',kind:'client',edits:[["!m.value?.contains(z)&&(fe=z),","!m.value?.contains(z)&&!1,"]]},
 // Panel: the close focus scrolls the document back to the initiator.
 {name:'close-scrolls',only:'gui-view',assertion:'gui:close-no-scroll',kind:'client',edits:[["focus({preventScroll:!0})})}function Se","focus()})}function Se"]]},
 // Conversation: the definite missing-record refusal keeps the frozen request (the reproduced original behaviour).
 {name:'missing-pending-kept',only:'gui-missing',assertion:'gui:missing-target-released',kind:'client',edits:[["selectedRecordMissing===!0&&delete o.pending[F],fe(h)","selectedRecordMissing===!0&&!1,fe(h)"]]},
 // Conversation: any refusal or lost reply releases the request (a lost accepted request would be sent again as a new one).
 {name:'any-error-releases',only:'gui-missing',assertion:'gui:lost-response-pending-kept',kind:'client',edits:[["(y&&b.company&&i&&o.pending[F]===i&&(h?.statusCode||h?.status)===404&&h?.data?.data?.selectedRecordMissing===!0&&delete o.pending[F],fe(h))","(b.company&&i&&delete o.pending[F],fe(h))"]]},
 // Conversation: a request already sent once is released by a later marked refusal (an earlier attempt could still be accepted).
 {name:'unknown-retry-releases',only:'gui-missing',assertion:'gui:unknown-then-missing-kept',kind:'client',edits:[["(y&&b.company&&i&&o.pending[F]===i&&","(b.company&&i&&o.pending[F]===i&&"]]},
 // Calendar page: a day-list consultation also opens the payment editor.
 {name:'day-consult-edits',only:'gui-consult',assertion:'gui:day-consult-read-only',kind:'client',edits:[["s=a=>{T.value=!1,M(a)}","s=a=>{T.value=!1,M(a),E.value=a,i.value=!0}"]]},
 // Calendar store: the pre-assignment stale-response guard removed (every reply writes the rows; a late company-A reply replaces fresh B rows).
 {name:'calendar-guard-removed',only:'gui-lifecycle',assertion:'gui:late-A-must-not-replace-refreshed-B',kind:'client',edits:[["return t!==h||l()!==e?!1:(this.payments=n,this.updateOverdueStatus(),!0)","return(this.payments=n,this.updateOverdueStatus(),!0)"]]},
 // Calendar store: only the latest-read check kept (a still-latest reply for the previous company is written).
 {name:'calendar-identity-unchecked',only:'gui-lifecycle',assertion:'gui:stale-company-calendar-reply-dropped',kind:'client',edits:[["return t!==h||l()!==e?!1:","return t!==h?!1:"]]},
 // Calendar store: only the identity check kept (an older same-company reply answered after a newer one is written).
 {name:'calendar-superseded-unchecked',only:'gui-lifecycle',assertion:'gui:superseded-calendar-reply-dropped',kind:'client',edits:[["return t!==h||l()!==e?!1:","return l()!==e?!1:"]]},
 // Calendar store: the read identity includes the token (a same-identity token refresh drops a legitimate reply).
 {name:'calendar-token-compare',only:'gui-lifecycle',assertion:'gui:same-identity-calendar-refresh-applies',kind:'client',edits:[["return t?.userId?String(t.userId)+\"|\"+String(t.organizationId||\"\"):\"\"}","return t?.userId?String(t.userId)+\"|\"+String(t.organizationId||\"\")+y().token:\"\"}"]]},
 // Request identity and uncertain-send recovery (plan omf-navi-agent-pending-exit-20261023), server: the send checks live turns only
 // (an archived accepted request is queued and executed again: the reproduced original behaviour).
 {name:'received-live-only',only:'request',assertion:'native:archived-request-never-reexecutes',kind:'server',edits:[['const archived = c ? await findCompanyReceivedRequest(ownerId, organizationId, requestId, c) : null;','const archived = null;']]},
 // Server: the send uses the raw request id again instead of the checked canonical one (a numeric id is stored as a number in its turn
 // but as a string in currentId, and the worker's claim refuses it: the reproduced defect of the parent fold).
 {name:'uncanonicalized-id',only:'request',assertion:'request:canonical-id-claimable',kind:'server',edits:[['const { requestId, text, target, requestHash } = companyRequestIdentity(body);','const { text, target, requestHash } = companyRequestIdentity(body), requestId = body.requestId;']]},
 // Server: an archived request id with another meaning is answered as the earlier request instead of the 409.
 {name:'received-meaning-unchecked',only:'request',assertion:'request:archived-meaning-conflict',kind:'server',edits:[['if (archived.requestHash !== requestHash) fail(409, "Request id has another meaning");','']]},
 // Server: an unadopted reset copy counts as accepted history (a request never accepted is answered from it).
 {name:'received-unadopted',only:'request',assertion:'request:unadopted-archive-not-evidence',kind:'server',edits:[['FinanceCompanyConversationArchive.find({ ownerId, organizationId, conversationId: c._id, segment: { $lt: c.segment || 0 }, "turns.id": requestId })','FinanceCompanyConversationArchive.find({ ownerId, organizationId, conversationId: c._id, "turns.id": requestId })']]},
 // Server: archives of another company, actor or conversation count (a fresh request here is answered from there).
 {name:'received-any-conversation',only:'request',assertion:'request:foreign-archive-not-evidence',kind:'server',edits:[['FinanceCompanyConversationArchive.find({ ownerId, organizationId, conversationId: c._id, segment: { $lt: c.segment || 0 }, "turns.id": requestId })','FinanceCompanyConversationArchive.find({ segment: { $lt: c.segment || 0 }, "turns.id": requestId })']]},
 // Server: New chat on an absent conversation answers "not accepted" without creating its fence.
 {name:'absent-reset-unfenced',only:'request',assertion:'request:absent-reset-fence',kind:'server',edits:[['await FinanceCompanyAssistant.create({ ...identity, revision: 1, lastReset: {','0 && await FinanceCompanyAssistant.create({ ...identity, revision: 1, lastReset: {']]},
 // Server: New chat on an empty live segment answers "not accepted" without advancing the revision (the reproduced original no-op).
 {name:'empty-reset-unfenced',only:'request',assertion:'request:empty-reset-fence',kind:'server',edits:[['const fenced = await FinanceCompanyAssistant.updateOne(resetFenceFilter(c), {','const fenced = { matchedCount: 1 } || await FinanceCompanyAssistant.updateOne(resetFenceFilter(c), {']]},
 // Server: a repeated reset id answers "not accepted" from its earlier fence without fencing again.
 {name:'lost-reset-not-refenced',only:'request',assertion:'request:lost-reset-refenced',kind:'server',edits:[['const fenced = await FinanceCompanyAssistant.updateOne({ ...resetFenceFilter(c), "lastReset.id": body.requestId }, {','const fenced = { matchedCount: 1 } || await FinanceCompanyAssistant.updateOne({ ...resetFenceFilter(c), "lastReset.id": body.requestId }, {']]},
 // Server: a repeated reset id is recognised whatever request it now names.
 {name:'lost-reset-meaning-unchecked',only:'request',assertion:'request:lost-reset-conflicting-meaning',kind:'server',edits:[['if (!sameResetMeaning(c.lastReset, meaning)) fail(409, "Request id has another meaning");','']]},
 // Server: New chat never looks the named request up (an accepted request is answered "not accepted").
 {name:'reset-pending-unrecognised',only:'request',assertion:'request:reset-recognises-accepted',kind:'server',edits:[['const found = meaning ? await findCompanyReceivedRequest(ownerId, organizationId, meaning.requestId, c) : null;','const found = null;']]},
 // Conversation: New chat needs turns again (an empty conversation with an uncertain request has no entry point).
 {name:'empty-new-chat-disabled',only:'gui-pending',assertion:'gui:empty-new-chat-entry',kind:'client',edits:[["disabled:e(k)||e(H)||!(e(ae).length||e(o).pending[e(F)])","disabled:e(k)||e(H)||!e(ae).length"]]},
 // Conversation: a fenced request is not released (the reproduced original behaviour after a successful New chat).
 {name:'fenced-pending-kept',only:'gui-pending',assertion:'gui:witness-reset-releases',kind:'client',edits:[["y.outcome===\"not_accepted\"&&(delete o.pending[F],X.value.trim()||(X.value=i.rawText))","y.outcome===\"not_accepted\"&&(X.value.trim()||(X.value=i.rawText))"]]},
 // Conversation: releasing a fenced request clears the typed text.
 {name:'fenced-text-cleared',only:'gui-pending',assertion:'gui:witness-text-kept',kind:'client',edits:[["X.value.trim()||(X.value=i.rawText)","X.value=\"\""]]},
 // Conversation: an accepted request's answer clears whatever the composer holds (the edited text is lost).
 {name:'received-clears-edited',only:'gui-received',assertion:'gui:accepted-edited-text-kept',kind:'client',edits:[["y.outcome===\"accepted\"?(delete o.pending[F],X.value===i.rawText&&(X.value=\"\"),","y.outcome===\"accepted\"?(delete o.pending[F],X.value=\"\","]]},
 // Conversation: an accepted archived request is released without showing its archived result.
 {name:'received-history-hidden',only:'gui-received',assertion:'gui:accepted-archived-recognised',kind:'client',edits:[["y.where===\"archive\"&&y.archive?.id&&(b.company||Qe(y.turn?.actions||[]),ft(y))","y.where===\"archive\"&&y.archive?.id&&(b.company||Qe(y.turn?.actions||[]),!1)"]]},
 // Conversation: a lost New chat reply drops the frozen reset request (the next press is a new reset without the same meaning).
 {name:'reset-identity-not-frozen',only:'gui-received',assertion:'gui:lost-reset-same-identity',kind:'client',edits:[["(v?.statusCode||v?.status)&&(q=null),W()&&fe(v)","q=null,W()&&fe(v)"]]},
 // Conversation: an answer about one request resolves whatever request is pending now.
 {name:'other-pending-resolved',only:'gui-received',assertion:'gui:other-pending-kept',kind:'client',edits:[["o.pending[F]!==i||y.requestId!==i.id||",""]]}
];
async function filesOf(dir,ext){const out=[];if(!existsSync(dir))return out;for(const e of await readdir(dir,{withFileTypes:true})){const f=path.join(dir,e.name);if(e.isDirectory())out.push(...await filesOf(f,ext));else if(f.endsWith(ext))out.push(f)}return out}
export default {name:'omf-navi-selection',covers:['server/services/financeCompanyAssistantService.ts','server/services/companyConversationHistoryService.ts','components/finance/AssistantPanel.vue','components/finance/AssistantConversation.vue','components/finance/NaviConsultButton.vue','composables/useNaviRecordSelection.ts','pages/invoices/index.vue','pages/budgets/index.vue','pages/recurring/index.vue','pages/calendar/index.vue','stores/calendar.ts','components/calendar/UpcomingPayments.vue','components/calendar/DayDetailModal.vue','scripts/finance-navi-selection-integration.cjs','scripts/finance-navi-selection-browser.cjs','scripts/zoomer-fixtures/omf-navi-selection.mjs'],async run(){
 const app=process.env.OMF_NAVI_SELECTION_APP_ROOT||root,built=path.join(app,'.output/server/index.mjs');
 if(!existsSync(built))return{pass:false,message:'omf-navi-selection: built app missing at '+built+' (build the tree first); no coverage granted'};
 const primaryOf=text=>{const lines=text.split(/\r?\n/),i=lines.findIndex(l=>/^(\S*Error\b|\s*\[?Error|.*\b(ECONNRESET|ECONNREFUSED|EADDRINUSE|ETIMEDOUT)\b)/.test(l)&&!/^(PASS|TIMING|APP_LOG|SUMMARY|CLEANUP|FAIL) /.test(l));return i<0?null:lines.slice(i,i+40).join('\n').slice(0,6000)};
 const appLogOf=text=>{const line=text.split(/\r?\n/).filter(l=>l.startsWith('APP_LOG ')).at(-1);try{return line?JSON.parse(line.slice(8)):null}catch{return null}};
 const legOf=d=>({exit:d.code,signal:d.signal,ms:d.ms,groups:groupsOf(d.text),failure:d.code===0?null:failureOf(d.text),failures:failuresOf(d.text),primary:d.code===0?null:primaryOf(d.text),appLog:d.code===0?null:appLogOf(d.text),passes:d.text.match(/^PASS .*$/gm)||[],summary:summaryOf(d.text),timing:timingOf(d.text),tail:d.text.split(/\r?\n/).filter(Boolean).slice(-6)});
 if(process.env.OMF_NAVI_SELECTION_MAIN_ONLY==='1'){
  const legs=[];
  for(const [i,only] of String(process.env.OMF_NAVI_SELECTION_DEBUG_GROUPS||'').split(';').entries()){const name='diagnostic-'+(i+1)+'-'+(only.replace(/[^a-z,-]/g,'').replace(/,/g,'+')||'all');legs.push({only,...legOf(await run(app,only,name))})}
  return{pass:false,message:JSON.stringify({diagnostic:'main-only run; never coverage',app,legs})};
 }
 const main=await run(app,'','main'),groups=groupsOf(main.text),summary=summaryOf(main.text),defects=[];
 let pass=main.code===0&&groups===EXPECTED&&!!summary&&!summary.failures?.length,control=null,setupError=DEFECTS.length?null:'no compiled defects recorded: this fixture cannot pass without them';
 if(!DEFECTS.length)pass=false;
 if(pass){
  const base=path.resolve(root,'.zoomer','navi-selection-mutants'),directory=path.resolve(base,randomUUID());
  if(!directory.startsWith(base+path.sep))throw Error('Unsafe owned mutant directory');
  await mkdir(directory,{recursive:true});
  try{
   // Packaged positive control: this build copied byte for byte, internal links dereferenced, must pass every group.
   await cp(path.join(app,'.output'),path.join(directory,'.output'),{recursive:true,dereference:true});
   const c=await run(directory,'','control');control={exit:c.code,groups:groupsOf(c.text),ms:c.ms,timing:timingOf(c.text),failure:c.code===0?null:failureOf(c.text),failures:failuresOf(c.text)};
   if(c.code!==0||control.groups!==EXPECTED)throw Error('packaged positive control must pass before defects: '+JSON.stringify(control));
   const kinds={server:await filesOf(path.join(directory,'.output/server/chunks'),'.mjs'),client:await filesOf(path.join(directory,'.output/public/_nuxt'),'.js')};
   const texts=new Map(await Promise.all([...kinds.server,...kinds.client].map(async f=>[f,await readFile(f,'utf8')])));
   const locate=(kind,anchor)=>{const found=kinds[kind].filter(f=>texts.get(f).includes(anchor));if(found.length!==1||texts.get(found[0]).split(anchor).length!==2)throw Error('anchor must occur once in one '+kind+' file ('+found.length+' files): '+anchor.slice(0,140));return found[0]};
   for(const defect of DEFECTS){
    const changed=new Map();let entry={name:defect.name,assertion:defect.assertion,only:defect.only};
    try{
     if(!defect.edits.length)throw Error('no anchors recorded for this defect');
     for(const [anchor,replacement] of defect.edits){const f=locate(defect.kind,anchor);changed.set(f,(changed.get(f)??texts.get(f)).replace(anchor,()=>replacement))}
     // An edited client asset: its size in the copy's static asset manifest follows the edited bytes (exactly one entry).
     if(defect.kind==='client'){
      const manifest=kinds.server.find(f=>f.endsWith(path.join('_','nitro.mjs')));if(!manifest)throw Error('static asset manifest not found');
      let m=changed.get(manifest)??texts.get(manifest);
      for(const [f,t] of [...changed].filter(([f])=>kinds.client.includes(f))){
       const name=path.basename(f),entry=new RegExp('("/_nuxt/'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'": \\{[^}]*?"size": )(\\d+)','g'),hits=[...m.matchAll(entry)];
       if(hits.length!==1)throw Error('asset manifest entry must occur once: '+name+' ('+hits.length+')');
       m=m.replace(entry,(all,head)=>head+Buffer.byteLength(t));
      }
      changed.set(manifest,m);
     }
     for(const [f,t] of changed)await writeFile(f,t);
     const m=await run(directory,defect.only),detected=m.code!==0&&m.text.includes('AssertionError')&&m.text.includes(defect.assertion);
     entry={...entry,files:[...changed.keys()].map(f=>path.relative(directory,f).split(path.sep).join('/')),exit:m.code,groups:groupsOf(m.text),ms:m.ms,timing:timingOf(m.text),detected,failure:failureOf(m.text),failures:failuresOf(m.text)};
    }catch(error){entry={...entry,setupError:String(error?.message||error),detected:false}}
    finally{for(const f of changed.keys())await writeFile(f,texts.get(f))}
    defects.push(entry);if(!entry.detected)pass=false;
   }
  }catch(error){pass=false;setupError=String(error?.message||error)}
  finally{await rm(directory,{recursive:true,force:true})}
 }
 return{pass:pass&&defects.length===DEFECTS.length&&DEFECTS.length>0,databaseCoverage:{executed:main.code===0,ownedProcess:main.code===0},message:JSON.stringify({exit:main.code,signal:main.signal,ms:main.ms,timing:timingOf(main.text),groups,expected:EXPECTED,failure:main.code===0?null:failureOf(main.text),failures:failuresOf(main.text),primary:main.code===0?null:primaryOf(main.text),passes:main.text.match(/^PASS .*$/gm)||[],summary,control,defects,setupError,
  limits:'Owned synthetic Mongo, loopback native HTTP and installed headless Chrome only; simulated worker claims and replies; no model/provider/mail/bank/Slack calls or production records. Selected-record transport, scope, lifecycle and GUI behaviour, and request identity across New chat (one canonical request id, a JSON-number id included) with uncertain-send recovery, only: not model judgement of a selected record, not a production reliability rate, no physical phone or Safari. Touch is Chrome touch emulation at 390 px; another tab is a real same-origin tab; a lost reply is a real accepted request whose browser copy is failed; a lost first copy is a browser request failed before the server (never accepted); a slow poll is a held real request. A second saved plan is what a simulated worker does with a re-queued request (a controlled native sequence), never a model decision or a production duplicate; the only effects are internal synthetic calendar plans, no money movement. The issuer bill, an unadopted archive copy and a recently claimed action are synthetic setup rows. The packaged copy is this build byte for byte; only each defect edits its compiled file.'})};
}};
