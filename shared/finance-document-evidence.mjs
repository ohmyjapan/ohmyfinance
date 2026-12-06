import { normalizeMerchant } from './finance-draft.mjs';
import { parseForeignAmount, dateDistanceDays } from './receipt-intake.mjs';

export const documentFieldLabels = {merchant:'利用先',companyInfo:'発行者の法人名',date:'書類の取引日',total:'書類の合計',currency:'通貨',invoiceNumber:'登録番号',receiptNumber:'注文・領収書番号',trackingNumber:'追跡番号',customerLabel:'書類の顧客表記',productName:'購入品',taxRate:'記載された税率'};
const keys=Object.keys(documentFieldLabels),plain=v=>v&&typeof v==='object'&&!Array.isArray(v),clean=(v,max)=>typeof v==='string'&&v.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v),norm=v=>String(v).normalize('NFKC').replace(/\s+/g,' ').trim(),numberTokens=q=>(q.replace(/(?<=\d),(?=\d{3}(?:\D|$))/g,'').match(/-?\d+(?:\.\d+)?/g)||[]).map(Number);

const MONTHS={jan:'01',january:'01',feb:'02',february:'02',mar:'03',march:'03',apr:'04',april:'04',may:'05',jun:'06',june:'06',jul:'07',july:'07',aug:'08',august:'08',sep:'09',sept:'09',september:'09',oct:'10',october:'10',nov:'11',november:'11',dec:'12',december:'12'};
const LEGAL_OR_GENERIC=new Set(['pbc','inc','llc','ltd','corp','co','kk','gmbh','sa','pty','limited','company','corporation','株式会社','合同会社','有限会社','tokyo','japan','global','international','services','payments','store','shop','online','group','holdings','the','and','for','new','city','west','east','north','south']);
// Verified brand aliases where the card statement descriptor uses the product name instead of the legal issuer name.
const MERCHANT_ALIASES={
 anthropic:['claude'],
 claude:['anthropic'],
 google:['gsuite','workspace'],
 shipandco:['shipco','ship']
};

function quoteHasLiteralDate(quote, targetDate){
 for(const m of quote.matchAll(/(\d{4})\s*[年\/.-]\s*(\d{1,2})\s*[月\/.-]\s*(\d{1,2})(?:日)?/g)){
  if([m[1],m[2].padStart(2,'0'),m[3].padStart(2,'0')].join('-')===targetDate)return true;
 }
 for(const m of quote.matchAll(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)){
  if([m[3],MONTHS[m[1].toLowerCase()],m[2].padStart(2,'0')].join('-')===targetDate)return true;
 }
 for(const m of quote.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+(\d{4})\b/gi)){
  if([m[3],MONTHS[m[2].toLowerCase()],m[1].padStart(2,'0')].join('-')===targetDate)return true;
 }
 return false;
}

function distinctiveTokens(text){
 return [...new Set(normalizeMerchant(text).split(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/).filter(t=>t&&!LEGAL_OR_GENERIC.has(t)&&(/^[a-z0-9]+$/.test(t)?t.length>=4:t.length>=2)))];
}

function merchantRelation(docMerchant, rowDescription){
 const a=normalizeMerchant(docMerchant), b=normalizeMerchant(rowDescription);
 if(!a||!b)return 'none';
 if(a===b)return 'exact';
 const docToks=distinctiveTokens(docMerchant), rowToks=distinctiveTokens(rowDescription);
 if(!docToks.length||!rowToks.length)return 'none';
 const expand=toks=>{const s=new Set(toks);for(const t of toks)for(const al of MERCHANT_ALIASES[t]||[])s.add(al);return s;};
 const rowSet=expand(rowToks), docSet=expand(docToks);
 // Require ALL distinctive tokens of the shorter name to be present in the other (prevents Tokyo Marine <-> Tokyo Midtown, Apple Music <-> Apple Bank)
 const shorter=docToks.length<=rowToks.length?docToks:rowToks;
 const longerSet=docToks.length<=rowToks.length?rowSet:docSet;
 if(shorter.every(t=>longerSet.has(t)))return 'partial';
 return 'none';
}

export const documentExtractionSchema={type:'object',additionalProperties:false,required:['complete','pages','records'],properties:{complete:{type:'boolean'},pages:{type:'array',maxItems:12,items:{type:'object',additionalProperties:false,required:['page','text'],properties:{page:{type:'integer',minimum:1,maximum:12},text:{type:'string',maxLength:12000}}}},records:{type:'array',maxItems:80,items:{type:'object',additionalProperties:false,required:['fields'],properties:{fields:{type:'array',maxItems:60,items:{type:'object',additionalProperties:false,required:['key','value','page','quote'],properties:{key:{type:'string',enum:keys},value:{type:'string',maxLength:1000},page:{type:'integer',minimum:1,maximum:12},quote:{type:'string',maxLength:1500}}}}}}}}};
function only(v,allowed){if(!plain(v)||Object.keys(v).some(k=>!allowed.includes(k)))throw Error('Invalid extraction shape');}
export function validateDocumentExtraction(input){
 only(input,['complete','pages','records']);if(typeof input.complete!=='boolean'||!Array.isArray(input.pages)||input.pages.length>12||!Array.isArray(input.records)||input.records.length>80)throw Error('Extraction exceeds limits');
 const pages=input.pages.map(p=>{only(p,['page','text']);if(!Number.isInteger(p.page)||p.page<1||p.page>12||!clean(p.text,12000))throw Error('Invalid document page');return {page:p.page,text:p.text};});
 if(new Set(pages.map(p=>p.page)).size!==pages.length||pages.reduce((n,p)=>n+p.text.length,0)>80000)throw Error('Invalid document pages');
 const records=input.records.map((r,index)=>{only(r,['fields']);if(!Array.isArray(r.fields)||!r.fields.length||r.fields.length>60)throw Error('Invalid record');const used=new Set();const fields=r.fields.map(f=>{only(f,['key','value','page','quote']);if(!keys.includes(f.key)||!clean(f.value,1000)||!f.value.trim()||!clean(f.quote,1500)||!f.quote.trim()||!pages.find(p=>p.page===f.page)?.text.includes(f.quote))throw Error('Extraction quote is missing');
  if(used.has(f.key)&&!['taxRate','productName'].includes(f.key))throw Error('Conflicting record fields');used.add(f.key);let value=norm(f.value);const quote=norm(f.quote);if(f.key==='taxRate'&&/^\d+(?:\.\d+)?\s*%$/.test(value))value=value.replace(/\s*%$/,'');let result=value;
  if(['total','taxRate'].includes(f.key)){if(!/^\d+(?:\.\d+)?$/.test(value)||!Number.isFinite(Number(value))||Number(value)>1e12||!numberTokens(quote).includes(Number(value)))throw Error('Invalid quoted number');result=Number(value);if(f.key==='taxRate'&&(result>100||![...quote.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].some(m=>Number(m[1])===result)))throw Error('Tax rate must be printed as a percentage');}
  else if(f.key==='date'){if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)throw Error('Invalid date');if(!quoteHasLiteralDate(quote,value))throw Error('Date has no literal evidence');}
  else if(f.key==='currency'){const hasSymbol=(value==='JPY'&&(quote.includes('円')||/[¥￥]\s*\d/.test(quote)))||(value==='USD'&&/(?:^|[^A-Za-z]|US)\$(?=\s*\d)/i.test(quote))||(value==='EUR'&&quote.includes('€'))||(value==='GBP'&&quote.includes('£'));if(!['JPY','USD','KRW','EUR','CNY','GBP','AUD','CAD','CHF','SGD','HKD','TWD'].includes(value)||!(quote.toUpperCase().includes(value)||hasSymbol))throw Error('Currency not stated');}
  else if(!quote.toLocaleLowerCase().includes(value.toLocaleLowerCase()))throw Error('Value has no literal evidence');
  if(f.key==='invoiceNumber'&&!/^T\d{13}$/.test(value))throw Error('Invalid registration number');return {key:f.key,value:result,page:f.page,quote:f.quote};});return {index,fields};});
 if(!input.complete && records.length)throw Error('Incomplete extraction cannot supply records'); if(new TextEncoder().encode(JSON.stringify(input)).length>280000)throw Error('Extraction exceeds response limit'); return {version:1,complete:input.complete,pages,records};
}
export function documentReading(doc){const x=doc.extraction;if(!x)return {state:'idle'};if(x.hash!==doc.hash)return {state:'stale'};if(x.state!=='ready')return {state:['queued','working','failed'].includes(x.state)?x.state:'idle'};try{const r=validateDocumentExtraction({complete:x.result.complete,pages:x.result.pages,records:x.result.records.map(r=>({fields:r.fields.map(f=>({...f,value:String(f.value)}))}))});return {state:'ready',hash:doc.hash,jobId:x.jobId||null,completedAt:x.completedAt,...r};}catch{return {state:'stale'}}}
export function documentDisplayReading(doc){const {pages,...reading}=documentReading(doc);return reading;}
const value=(record,key)=>record.fields.find(f=>f.key===key)?.value;

export function matchDocumentRecords(reading,rows,valuesByLine={},options={}){
 if(reading.state!=='ready'||!reading.complete)return [];
 const isRefund=options?.isRefund===true;
 const targetKind=isRefund?'credit_review':'expense';
 return reading.records.map(record=>{const matches=[];for(const row of rows.filter(r=>r.kind===targetKind)){const v=valuesByLine[row.line]||{},signals=[],conflicts=[];const total=value(record,'total'),currency=value(record,'currency'),date=value(record,'date'),merchant=value(record,'merchant')||value(record,'companyInfo');
  const rowCurrency=row.currency||'JPY';
  const rowAmount=isRefund?Math.abs(row.amount):row.amount;
  const isForeignContext=Boolean(currency&&currency!==rowCurrency);
  const foreign=isForeignContext?parseForeignAmount(row.foreignAmount,{allowNegative:isRefund}):null;
  const foreignAbs=foreign?Math.abs(foreign.amount):null;
  const foreignExactCurrency=Boolean(isForeignContext&&total!==undefined&&foreign&&foreign.currency===currency&&Math.abs(foreignAbs-total)<0.005);
  const foreignUnknownCurrency=Boolean(isForeignContext&&total!==undefined&&foreign&&!foreign.currency&&Math.abs(foreignAbs-total)<0.005);
  const identifier=['receiptNumber','trackingNumber'].some(key=>value(record,key)&&v[key]&&norm(value(record,key))===norm(v[key]));if(identifier)signals.push('注文・追跡番号が一致');

  if(foreignExactCurrency){
   signals.push('外貨金額が一致');
  }else if(foreignUnknownCurrency){
   signals.push('外貨金額が近似');
   conflicts.push('通貨が未確定');
  }else{
   if(total!==undefined){if(total===rowAmount)signals.push('金額が一致');else conflicts.push('金額が相違');}
   if(currency&&currency!==rowCurrency)conflicts.push('通貨が相違');
  }

  const dayGap=date?dateDistanceDays(date,row.purchaseDate):null;
  if(date===row.purchaseDate){
   signals.push('利用日が一致');
  }else if(isForeignContext&&dayGap!==null&&dayGap<=2){
   signals.push('利用日が近似');
  }else if(date&&date!==row.processingDate){
   conflicts.push('日付が相違');
  }

  const mRel=merchant?merchantRelation(merchant,row.description):'none';
  if(mRel==='exact')signals.push('利用先が一致');
  else if(isForeignContext&&mRel==='partial')signals.push('利用先が部分一致');

  const domesticExact=signals.includes('金額が一致')&&signals.includes('利用日が一致')&&signals.includes('利用先が一致')&&currency===rowCurrency;
  const foreignExact=foreignExactCurrency&&(signals.includes('利用日が一致')||signals.includes('利用日が近似'))&&(signals.includes('利用先が一致')||signals.includes('利用先が部分一致'));
  const exact=identifier||domesticExact||foreignExact;

  const domesticCandidate=signals.includes('金額が一致')&&(signals.includes('利用日が一致')||signals.includes('利用先が一致'));
  const foreignCandidate=(foreignExactCurrency||foreignUnknownCurrency)&&(signals.includes('利用日が一致')||signals.includes('利用日が近似')||signals.includes('利用先が一致')||signals.includes('利用先が部分一致'));
  if(identifier||domesticCandidate||foreignCandidate){
   matches.push({line:row.line,description:row.description,date:row.purchaseDate,amount:row.amount,...(row.foreignAmount?{foreignAmount:row.foreignAmount}:{}),signals,conflicts,exact:!!exact&&!conflicts.length});
  }
 }const exact=matches.filter(m=>m.exact);return {record:record.index,status:exact.length===1?'candidate':exact.length>1?'ambiguous':matches.length?'review':'unmatched',matches};});
}

export function matchDocumentAcrossImports(reading,imports,valuesByImportLine={},options={}){
 if(reading.state!=='ready'||!reading.complete)return [];
 return reading.records.map(record=>{
  const matches=[];
  for(const batch of imports||[]){
   const scoped=matchDocumentRecords({state:'ready',complete:true,records:[record]},batch.rows||[],valuesByImportLine[batch.importId]||{},options)[0];
   if(!scoped)continue;
   for(const m of scoped.matches)matches.push({importId:batch.importId,...m});
  }
  const exact=matches.filter(m=>m.exact);
  const ranked=(exact.length?exact:matches).sort((a,b)=>(Number(b.exact)-Number(a.exact))||(a.conflicts.length-b.conflicts.length)||(b.signals.length-a.signals.length));
  return {record:record.index,status:exact.length===1?'candidate':exact.length>1?'ambiguous':matches.length?'review':'unmatched',matches:ranked};
 });
}

// Only literal non-accounting fields are offered. Printed tax percentage is separate from tax category.
export function documentSuggestions(record){const out=[];for(const key of ['companyInfo','invoiceNumber','receiptNumber','trackingNumber','productName','taxRate']){const fields=record.fields.filter(f=>f.key===key),distinct=[...new Set(fields.map(f=>f.value))];if(distinct.length===1)out.push({...fields[0],label:documentFieldLabels[key]});}return out;}
export function documentConsultation(docs, evidence={}){const records=[];for(const doc of docs||[]){const reading=doc.reading;if(reading?.state!=='ready'||!reading.complete||reading.hash!==doc.hash)continue;for(const record of reading.records.slice(0,20))records.push({documentId:doc.id,kind:doc.kind,hash:doc.hash,record:record.index,associationReviewed:doc.selectedRecord?.index===record.index||Object.values(evidence).some(e=>e?.documentId===doc.id&&e?.extraction?.hash===doc.hash&&e?.extraction?.record===record.index),fields:record.fields.map(f=>({key:f.key,value:f.value,page:f.page,quote:f.quote})),verified:false});if(records.length>=30)break;}let size=0;return records.slice(0,30).filter(r=>{size+=JSON.stringify(r).length;return size<=20000});}
