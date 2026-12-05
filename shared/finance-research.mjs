import { fields, validateValues, purposeChoices } from './finance-draft.mjs';

export const researchFields = fields.filter(f => !['date','status','sourceId','referenceNumber','notes','tags','items'].includes(f.key));
const textFields=researchFields.filter(f=>['text','textarea'].includes(f.kind)).map(f=>f.key);
export const textValueContract='For text fields companyInfo, invoiceNumber, receiptNumber, trackingNumber, productName and janCode, valueJson is JSON.stringify of the text, including its surrounding double quotes. Never return bare text, numbers, null, arrays or objects. Preserve Unicode, identifier prefixes and leading zeros; escape embedded quotes, backslashes and newlines as JSON. This encoding applies only to finding.valueJson; summary, question, reasons, citations and supplier properties remain ordinary strings. Unknown text is omitted rather than invented. An intentional evidence-supported clear may use a JSON-encoded empty string except invoiceNumber, which needs a captured T-number. Correct encoding does not prove an item-to-payment association, legal identity, registration or tax treatment; existing evidence checks still apply.';
const citationSchema={type:'array',items:{type:'object',additionalProperties:false,required:['sourceId','quote'],properties:{sourceId:{type:'string'},quote:{type:'string'}}}};
export const referenceValueContract='For reference fields, valueJson is JSON.stringify of an existing registered _id, including the surrounding double quotes in its content, for example "0123456789abcdef01234567". Never return the bare ID, a number, a name, an object or null. Even an ID containing only digits is a string. Choose the ID from the supplied references for that field; formatting does not establish which account, supplier or customer is correct. If no registered choice is supported, omit the finding. The JSON-encoded empty string is allowed only for an intentional evidence-supported clear, not as a substitute for an unknown choice. Keep customer and purpose consistent. Never invent or automatically replace an ID.';
export const numericValueContract='For numeric fields taxRate and productPrice, valueJson must encode a JSON number, for example 10 or 1200.5, never a quoted string such as "10", a percentage string or a comma-formatted amount. Document extraction records use strings for transcription; research findings use the destination field type. Unknown amounts are not zero: omit an unsupported finding rather than guessing. Null may clear an unsupported productPrice only with evidence and confirmation. Receipt numbers, JAN codes, invoice numbers, reference IDs and names remain JSON strings. Preserve the printed identifier exactly, including leading zeros and prefix punctuation such as # in #000010; do not strip those as numeric formatting. Exclude a field label such as No. from the identifier, while retaining the identifier prefix. Numeric formatting does not establish purchase association, tax treatment or a printed tax percentage.';
export const purposeContract='For purpose, use exactly one of these values: '+purposeChoices.map(c=>c.value+' ('+c.label+'): '+c.meaning).join(' ')+' Put explanations in reason, never in valueJson. customerId must be an existing registered customer _id and may be nonempty only with purpose customer. Propose purpose and customerId together when both need to change. If customer use is supported but the customer identity is unknown, leave customerId empty and ask only for the missing identity. Do not invent an ID or clear an existing customer without evidence.';
const findingSchema=(keys,valueSchema)=>({type:'object',additionalProperties:false,required:['field','valueJson','reason','basis','citations'],properties:{field:{type:'string',enum:keys},valueJson:valueSchema,reason:{type:'string'},basis:{type:'string',enum:['literal','reasoned']},citations:citationSchema}});
export const reportSchema={
 type:'object',additionalProperties:false,required:['summary','question','findings','supplier'],
 properties:{
  summary:{type:'string',maxLength:600},question:{type:'string',maxLength:300},
  findings:{type:'array',items:{anyOf:[
   findingSchema(['purpose'],{type:'string',enum:purposeChoices.map(c=>JSON.stringify(c.value)),description:purposeContract}),
   findingSchema(researchFields.filter(f=>f.kind==='number').map(f=>f.key),{type:'string',pattern:'^(?:null|(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$',description:numericValueContract}),
   findingSchema(researchFields.filter(f=>f.ref).map(f=>f.key),{type:'string',pattern:'^"(?:[a-fA-F0-9]{24})?"$',description:referenceValueContract}),
   findingSchema(textFields,{type:'string',pattern:String.raw`^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"$`,description:textValueContract})
  ]}},
  supplier:{anyOf:[{type:'null'},{type:'object',additionalProperties:false,required:['shopName','legalName','invoiceNumber','citations'],properties:{
   shopName:{type:'string'},legalName:{type:'string'},invoiceNumber:{type:'string'},citations:citationSchema
  }}]}
 }
};
const purposeError=(code,message)=>Object.assign(Error(message),{code});
const evidenceError=(message,target)=>Object.assign(Error(message),{code:'finding_evidence_invalid',target});
const referenceError=field=>Object.assign(Error('Reference finding must encode a JSON string ID or an intentional empty string'),{code:'reference_value_invalid',field});
const textError=field=>Object.assign(Error('Text finding must encode a JSON string'),{code:'text_value_invalid',field});
export function validationFeedback(error){
 if(error?.code==='text_value_invalid')return {code:error.code,message:error.message,fields:[error.field],instruction:textValueContract};
 if(error?.code==='reference_value_invalid')return {code:error.code,message:error.message,fields:[error.field],instruction:referenceValueContract};
 if(error?.code==='numeric_value_invalid')return {code:error.code,message:'A numeric finding must contain a JSON number or null, not a JSON string.',fields:[error.field],instruction:numericValueContract};
 if(error?.code==='finding_evidence_invalid')return {code:error.code,message:error.message,fields:[error.target],instruction:'Repair the rejected citations using captured evidence or withdraw the unsupported finding. A tax percentage requires printed purchase mail or document evidence. Preserve already valid values and citations.'};
 if(['search_scope_invalid','question_repeated'].includes(error?.code))return {code:error.code,issues:error.issues||[],instruction:'Correct the identified evidence-scope or repeated-answer issues in the actual phrases. Use supplied settled facts to remove repeated questions, preserving questions about still-missing details and concrete conflicts. Restrict conclusions to the captured returned evidence, and leave absence or exhaustive agreement unverified. A later disclaimer does not repair an earlier absolute claim. Preserve supported findings and exact quotations. Do not introduce or change mapped values; omit a finding if its reasoning cannot be supported.'};
 const code=['purpose_invalid','purpose_customer_conflict'].includes(error?.code)?error.code:'output_invalid';
 return {code,message:code==='purpose_invalid'?'purpose must be one of the exact accepted values.':code==='purpose_customer_conflict'?'A nonempty customerId requires purpose customer in the combined proposal.':String(error?.message||'Invalid report').slice(0,300),fields:code==='purpose_invalid'?['purpose']:code==='purpose_customer_conflict'?['purpose','customerId']:[],purposeChoices,instruction:purposeContract};
}
const diagnosticMessages={question_repeated:'回答済みの内容を質問しているため、結果を保存できませんでした。',search_scope_invalid:'検索範囲を超える断定が残ったため、結果を保存できませんでした。',search_review_failed:'調査の説明・質問を確認できなかったため、結果を保存できませんでした。',purpose_invalid:'用途の選択肢が正しくないため、結果を保存できませんでした。',purpose_customer_conflict:'用途と顧客の組み合わせを確認できなかったため、結果を保存できませんでした。',output_invalid:'提案の項目または引用を検証できませんでした。',evidence_invalid:'取得した資料を検証できませんでした。',interpreter_failed:'AIの調査を完了できませんでした。',timed_out:'調査が制限時間内に完了しませんでした。',delivery_failed:'調査結果の送信または受理を完了できませんでした。'};
export function validateDiagnostic(input){
 if(!input||Object.keys(input).some(k=>!['code','correctionAttempted'].includes(k))||!Object.hasOwn(diagnosticMessages,input.code)||typeof input.correctionAttempted!=='boolean')throw Error('Invalid research diagnostic');
 return {code:input.code,correctionAttempted:input.correctionAttempted};
}
export function diagnosticMessage(input){return Object.hasOwn(diagnosticMessages,input?.code)?diagnosticMessages[input.code]:'この評価は完了できませんでした。'}
const string=(v,max=2000)=>{if(typeof v!=='string'||v.length>max||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v))throw Error('Invalid research text');return v.trim()};
export function validateSources(input) {
 if(!Array.isArray(input)||input.length>30)throw Error('Too many research sources');
 const seen=new Set();
 return input.map(s=>{
  if(!s||!/^s[0-9]{1,3}$/.test(s.id)||seen.has(s.id)||!['context','web','mail','document','registry','spreadsheet','search'].includes(s.kind))throw Error('Invalid research source');
  seen.add(s.id);
  const text=string(s.text,80000),title=string(s.title,300),url=string(s.url||'',2000);
  if(url){const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password)throw Error('Invalid source URL')}
  if(!text||!title||!/^[a-f0-9]{64}$/.test(s.hash||'')||!Number.isFinite(Date.parse(s.capturedAt)))throw Error('Missing source evidence');
  return {id:s.id,kind:s.kind,text,title,url,hash:s.hash,capturedAt:s.capturedAt,...(s.documentId?{documentId:string(s.documentId,24)}:{})};
 });
}
// A page read that failed is saved like any read: a waiting room answers with an empty page, and the browser shows its
// own error page under an address that is not https. This sorts and refuses nothing: such a web capture after the first
// source goes to `skipped` with its reason, and every other entry stays, the same object in the same order, for the
// strict check above.
export function usableSources(input){
 if(!Array.isArray(input))return {sources:input,skipped:[]};
 const blank=v=>typeof v==='string'&&!v.trim(),sources=[],skipped=[];
 input.forEach((s,i)=>{
  let reason='';
  if(i>0&&s&&s.kind==='web'){
   if(blank(s.text))reason='empty_text';
   else if(blank(s.title))reason='empty_title';
   else if(typeof s.url==='string'&&s.url){try{if(new URL(s.url).protocol!=='https:')reason='not_https'}catch{}}
  }
  if(reason)skipped.push({id:s.id,kind:s.kind,url:s.url,reason,capturedAt:s.capturedAt});else sources.push(s);
 });
 return {sources,skipped};
}
// A registration number may be printed with spaces between its characters, as the tax office's page prints it.
// The quote shows the number when it holds it letter for letter, or holds the same T and the same 13 digits on one
// line with only spaces between them: no letter or digit touching the T, and no further digit after the thirteenth.
const numberSpace='[ \\t\\u00a0\\u2000-\\u200a\\u202f\\u205f\\u3000]';
const spacedNumber=new RegExp('(?<![0-9A-Za-z])T(?:'+numberSpace+'*[0-9]){13}(?!'+numberSpace+'*[0-9])','g');
export function quoteShowsNumber(quote,number){
 if(quote.includes(number))return true;
 if(!/^T[0-9]{13}$/.test(number))return false;
 for(const shown of quote.matchAll(spacedNumber))if(shown[0].replace(/[^T0-9]/g,'')===number)return true;
 return false;
}
export function validateReport(raw,context,sources) {
 if(!raw||typeof raw!=='object'||Object.keys(raw).some(k=>!['summary','question','findings','supplier'].includes(k)))throw Error('Invalid research report');
 const summary=string(raw.summary,600),question=string(raw.question,300);
 function citations(input,target){
  if(!Array.isArray(input)||!input.length||input.length>8)throw evidenceError('Citations required',target);
  return input.map(c=>{const source=sources.find(s=>s.id===c.sourceId),quote=string(c.quote,4000);if(!source||!quote||!source.text.includes(quote))throw evidenceError('Citation is not in captured evidence',target);return {sourceId:source.id,quote}});
 }
 if(!Array.isArray(raw.findings)||raw.findings.length>researchFields.length)throw Error('Invalid findings');
 const found=new Set(),parsed=raw.findings.map(f=>{
  if(!f||!researchFields.some(x=>x.key===f.field)||found.has(f.field)||!['literal','reasoned'].includes(f.basis))throw Error('Invalid research field');found.add(f.field);
  const field=researchFields.find(x=>x.key===f.field);let value;
  try{value=JSON.parse(string(f.valueJson,6000))}catch(error){if(field.ref)throw referenceError(f.field);if(textFields.includes(f.field))throw textError(f.field);throw error}
  if(textFields.includes(f.field)&&typeof value!=='string')throw textError(f.field);
  if(field.ref&&(typeof value!=='string'||value!==''&&!/^[a-f\d]{24}$/i.test(value)))throw referenceError(f.field);
  if(researchFields.find(x=>x.key===f.field).kind==='number'&&value!==null&&typeof value!=='number')throw Object.assign(Error('Invalid numeric finding type'),{code:'numeric_value_invalid',field:f.field});
  if(f.field==='purpose'&&!purposeChoices.some(c=>c.value===value))throw purposeError('purpose_invalid','Invalid purpose choice');
  return {...f,value};
 });
 // Purpose and customer are one decision; validating against old values rejects a valid pair.
 const combined={...context.values,...Object.fromEntries(parsed.map(f=>[f.field,f.value]))};
 if(combined.purpose!=='customer'&&combined.customerId)throw purposeError('purpose_customer_conflict','Customer requires customer purpose');
 const validated=validateValues(combined),findings=parsed.map(f=>{
  const field=researchFields.find(x=>x.key===f.field),value=f.value,proof=citations(f.citations,f.field),reason=string(f.reason,1200);
  if(JSON.stringify(validated[f.field])!==JSON.stringify(value))throw Error('Invalid field value');
  if(field.ref&&value&&!context.references[field.ref]?.some(r=>String(r._id)===value))throw Error('Unregistered reference');
  if(f.basis==='literal'&&['productName','companyInfo','receiptNumber','trackingNumber','janCode'].includes(f.field)&&typeof value==='string'&&value&&!proof.some(c=>c.quote.includes(value)))throw evidenceError('Literal field must appear in its quote',f.field);
  if(f.field==='invoiceNumber'&&(!/^T[0-9]{13}$/.test(value)||!proof.some(c=>quoteShowsNumber(c.quote,value))))throw evidenceError('Invoice number needs literal evidence',f.field);
  if(f.field==='taxRate'&&!proof.some(c=>['mail','document'].includes(sources.find(s=>s.id===c.sourceId).kind)&&new RegExp('(?:^|[^0-9.])'+String(value).replace('.','\\.')+'\\s*[%％]').test(c.quote)))throw evidenceError('Tax rate needs a printed purchase percentage',f.field);
  return {field:f.field,value,valueJson:f.valueJson,basis:f.basis,reason,citations:proof};
 });
 let supplier=null;
 if(raw.supplier){
  const p=raw.supplier,proof=citations(p.citations,'supplier'),shopName=string(p.shopName,200),legalName=string(p.legalName,200),invoiceNumber=string(p.invoiceNumber,14);
  if(!shopName||!legalName||!proof.some(c=>c.quote.includes(legalName))||(invoiceNumber&&(!/^T[0-9]{13}$/.test(invoiceNumber)||!proof.some(c=>quoteShowsNumber(c.quote,invoiceNumber)))))throw evidenceError('Supplier identity needs literal evidence','supplier');
  supplier={shopName,legalName,invoiceNumber,citations:proof};
 }
 return {summary,question,findings,supplier};
}
// Bounded snapshot of a research row for the purchase-chat context: state, summary, question, findings (3 quotes of 300 characters each),
// supplier candidate, applied fields. No captured source text, no URLs. A stale row (its draft or source moved on) keeps its summary and
// question but omits findings and supplier, so old findings are never read as current settled evidence.
// `reference` is the server-owned immutable identity of the displayed report (kind, research id, request id, row revision, content hash and
// the draft/source binding it was produced against; computed by the server with researchProposalReference and passed in, this module stays
// browser-safe): the only way a later command may name this report. It declares neither an official registration nor a tax decision; it
// identifies what was displayed, and a stale row carries none.
const cut=(value,max)=>typeof value!=='string'?'':value.length>max?value.slice(0,max):value;
export function researchSummary(research, references, stale=false, reference=null) {
 if(!research)return null;
 const name=(key,value)=>{const field=researchFields.find(f=>f.key===key);if(!field?.ref||typeof value!=='string'||!value)return value;const row=(references?.[field.ref]||[]).find(r=>String(r._id)===value);return row?.name||value};
 const report=research.report||null;
 const findings=stale?[]:(report?.findings||[]).map(f=>({field:f.field,label:researchFields.find(x=>x.key===f.field)?.label||f.field,value:f.value,displayValue:name(f.field,f.value),basis:f.basis,reason:cut(f.reason,1200),quotes:(f.citations||[]).slice(0,3).map(c=>cut(c.quote,300))}));
 return {
  state:cut(research.state,30),stale:!!stale,instruction:cut(research.instruction,2000),summary:cut(report?.summary,600),question:cut(report?.question,300),findings,
  reference:stale||!reference||typeof reference!=='object'?null:{kind:reference.kind,id:reference.id,requestId:reference.requestId,revision:reference.revision,hash:reference.hash,importId:reference.importId,line:reference.line,key:reference.key,sourceHash:reference.sourceHash,draftRevision:reference.draftRevision},
  supplier:!stale&&report?.supplier?{shopName:cut(report.supplier.shopName,200),legalName:cut(report.supplier.legalName,200),invoiceNumber:cut(report.supplier.invoiceNumber,14)}:null,
  applied:research.applied?{fields:Array.isArray(research.applied.fields)?research.applied.fields.slice(0,30):[],at:research.applied.at||null}:null,
  updatedAt:research.updatedAt||null,
  meaning:stale?'This research ran against an earlier draft or source state; its findings are omitted because they are not current settled evidence. A new research request is needed for current findings.':'Findings and the supplier candidate are proposals from OMF\'s own research; each still needs on-page confirmation and is not a saved value.'
 };
}
export function parseRegistry(raw,number,date) {
 if(!/^T[0-9]{13}$/.test(number)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||new Date(date).toISOString().slice(0,10)!==date)throw Error('Invalid registry request');
 const rows=raw?.announcement;
 if(!Array.isArray(rows)||String(raw.count)!==String(rows.length)||rows.length!==1)throw Error('Registry response does not identify one issuer');
 const row=rows[0];
 if(row.registratedNumber!==number||!row.name||!row.registrationDate)throw Error('Registry identity mismatch');
 const dates=[row.registrationDate,row.disposalDate,row.expireDate].filter(Boolean);
 if(dates.some(d=>!/^\d{4}-\d{2}-\d{2}$/.test(d)||new Date(d).toISOString().slice(0,10)!==d))throw Error('Invalid registry dates');
 const active=row.registrationDate<=date&&(!row.disposalDate||date<row.disposalDate)&&(!row.expireDate||date<row.expireDate);
 return {number,legalName:row.name,registeredAddress:row.address||row.addressRequest||'',registeredFrom:row.registrationDate,asOf:date,active,disposalDate:row.disposalDate||'',expireDate:row.expireDate||''};
}
