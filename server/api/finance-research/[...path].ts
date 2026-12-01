import {defineEventHandler,setHeader,getQuery} from 'h3'
import {uploadResearchArtifact,downloadResearchArtifact,attachResearchArtifact} from '../../services/financeResearchDocumentService'
import {financeUser,fail} from '../../services/financeService'
import {boundedBody} from '../../services/financeDraftService'
import {claimEvaluation,evaluationProgress,evaluationDocument,finishEvaluation} from '../../services/financeEvaluationService'
import {FinanceChatAgent} from '../../models/FinanceChat'
import {chatAgent} from '../../services/financeChatService'
import {researchView,queueResearch,claimResearch,researchProgress,researchDocument,finishResearch,applyResearch,saveResearchSupplier} from '../../services/financeResearchService'
import {claimIntakeResearch,intakeResearchProgress,finishIntakeResearch} from '../../services/financeIntakeResearchService'
import {claimIntakeLookup,holdsIntakeLookup,intakeLookupProgress,finishIntakeLookup} from '../../services/financeIntakeLookupService'
import {calendarCompany} from '../../utils/calendarAccess'
export default defineEventHandler(async event=>{
 setHeader(event,'Cache-Control','no-store')
 const parts=(event.path.split('?')[0].split('/api/finance-research/')[1]||'').split('/').filter(Boolean)
 const body=async()=>{try{return JSON.parse((await boundedBody(event,1800000)).toString('utf8'))}catch(e:any){if(e.statusCode)throw e;fail(400,'Invalid research request')}}
 try{
  if(parts[0]==='worker'){
   const agent=await chatAgent(event)
   if(event.method!=='POST')fail(404,'Research endpoint not found')
   // `intakeResearch` (optional boolean) is the new worker's capability flag: an older worker reports none, and the intake page
   // then refuses to queue until the worker is restarted on the released tree.
   if(parts.length===2&&parts[1]==='status'){const status=await body();if(!agent.researchEnabled||!/^http:\/\/127\.0\.0\.1:[0-9]+\/setup\/[a-f0-9]{64}$/.test(status.settingsUrl||'')||typeof status.ntaConfigured!=='boolean'||(status.intakeResearch!==undefined&&typeof status.intakeResearch!=='boolean'))fail(400,'Invalid research status');await FinanceChatAgent.updateOne({_id:agent._id},{$set:{researchStatus:{settingsUrl:status.settingsUrl,ntaConfigured:status.ntaConfigured,...(typeof status.intakeResearch==='boolean'?{intakeResearch:status.intakeResearch}:{})}}});return {success:true}}
   if(parts[1]==='evaluation'){
    if(parts.length===3&&parts[2]==='claim')return claimEvaluation(agent)
    if(parts.length===4&&parts[3]==='progress')return evaluationProgress(agent,parts[2],await body())
    if(parts.length===4&&parts[3]==='result')return finishEvaluation(agent,parts[2],await body())
    if(parts.length===4&&parts[3]==='document'){const doc=await evaluationDocument(agent,parts[2],await body());setHeader(event,'Content-Type',doc.doc.mimeType);return doc.bytes}
    fail(404,'Evaluation worker endpoint not found')
   }
   if(parts[1]==='intake'){
    if(parts.length===3&&parts[2]==='claim'){
     const own=await claimIntakeResearch(agent)
     return own.job?own:claimIntakeLookup(agent)
    }
    if(parts.length===4&&(parts[3]==='progress'||parts[3]==='result')){
     const posted=await body()
     const lookup=await holdsIntakeLookup(agent,parts[2],posted?.lease)
     if(parts[3]==='progress')return lookup?intakeLookupProgress(agent,parts[2],posted):intakeResearchProgress(agent,parts[2],posted)
     return lookup?finishIntakeLookup(agent,parts[2],posted):finishIntakeResearch(agent,parts[2],posted)
    }
    fail(404,'Intake research worker endpoint not found')
   }
   if(parts.length===2&&parts[1]==='claim')return await claimResearch(agent)
   if(parts.length===3&&parts[2]==='progress')return await researchProgress(agent,parts[1],await body())
   if(parts.length===3&&parts[2]==='result')return await finishResearch(agent,parts[1],await body())
   if(parts.length===3&&parts[2]==='artifact')return await uploadResearchArtifact(agent,parts[1],getQuery(event),await boundedBody(event,10485760))
   if(parts.length===3&&parts[2]==='document'){const doc=await researchDocument(agent,parts[1],await body());setHeader(event,'Content-Type',doc.doc.mimeType);return doc.bytes}
   fail(404,'Research endpoint not found')
  }
  const ownerId=await financeUser(event)
  if(parts.length===3&&parts[1]==='artifacts'){if(event.method==='GET'){const result=await downloadResearchArtifact(ownerId,parts[0],parts[2]);setHeader(event,'Content-Type',result.artifact.mimeType);return result.bytes}if(event.method==='POST')return await attachResearchArtifact(ownerId,parts[0],parts[2],await body())}
  if(parts[0]==='imports'&&parts[2]==='drafts'&&[4,5].includes(parts.length)){
   const line=Number(parts[3]);if(!Number.isSafeInteger(line)||line<2)fail(400,'Invalid line')
   if(parts.length===4&&event.method==='GET')return await researchView(ownerId,parts[1],line)
   if(parts.length===4&&event.method==='POST')return await queueResearch(ownerId,parts[1],line,await body())
   if(parts.length===5&&parts[4]==='apply'&&event.method==='POST')return await applyResearch(ownerId,parts[1],line,await body())
   if(parts.length===5&&parts[4]==='supplier'&&event.method==='POST')return await saveResearchSupplier(ownerId,parts[1],line,await body(),(await calendarCompany(event)).organizationId)
  }
  fail(404,'Research endpoint not found')
 }catch(e:any){if(e.statusCode)throw e;console.error('[Finance research] request failed',e.name||'Error');fail(500,'Research request failed')}
})
