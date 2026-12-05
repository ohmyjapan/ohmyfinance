import mongoose, { Schema } from 'mongoose'
import { FinanceInventoryMatch } from './FinanceInventoryMatch'
import { FinanceMerchantLink } from './FinanceMerchantLink'
import { FinanceDraft, FinanceDocument } from './FinanceDraft'
import { FinanceReceiptInbox } from './FinanceReceiptIntake'
import { FinanceReview, FinanceReviewAgent, FinanceHistory } from './FinanceReview'

const oid = Schema.Types.ObjectId
const common = { timestamps: true, toJSON: { virtuals: true } }
const account = new Schema({
  ownerId: { type: oid, required: true, index: true },
  name: { type: String, required: true }, provider: { type: String, default: 'amex', enum: ['amex', 'aplus'] },
  cardIdentifiers: { type: [String], required: true }, primaryCard: { type: String, required: true },
  otpRecipient: { type: String, required: function (this: any) { return this.provider !== 'aplus' } }, otpMailbox: { type: String, required: function (this: any) { return this.provider !== 'aplus' } },
  forwarded: { type: Boolean, default: false }, active: { type: Boolean, default: true },
  jobId: String, jobState: { type: String, default: 'idle' }, jobRequestedAt: Date,
  // The source of the current job when it is not the closed statement (case omf-amex-recent-activity-20261102): 'recent' only by the owner's explicit request on an Amex account, cleared by
  // every closed enqueue in that same atomic write. Absent is the closed statement, as every job before it, so an account that never asked for recent activity never holds this field.
  jobSource: { type: String, enum: ['recent'] },
  statementHealth: { type: Schema.Types.Mixed, select: false }, jobFinishedAt: Date,
  pendingHealthFacts: { type: [Schema.Types.Mixed], default: undefined, select: false },
  jobDeviceId: oid, jobLeaseUntil: Date, lastAttemptAt: Date, lastSuccessAt: Date, lastMessage: String,
    aplusRunHistory: { type: [new Schema({ jobId: String, attempt: String, stage: String, outcome: String, state: String, month: String, scheduledDay: String, statementFiles: Number, pendingFiles: Number, unavailableMonths: { type: [String], default: undefined }, recovery:{type:new Schema({registered:Number,reconciled:Number,pendingReconciled:Number,conflictMonths:[String],unrestoredMonths:[String],collectionFailed:Boolean},{_id:false}),default:undefined}, at: Date }, { _id: false })], default: undefined, select: false },
  aplusExportReservations: { type: [new Schema({ month: String, jobId: String, attemptId: String, deviceId: oid }, { _id: false })], default: undefined, select: false },
  aplusCancelledDispatches: { type: [String], default: undefined, select: false },
  // Automatic Aplus collection (plan omf-auto-sync-build-20261014 §2 A1): on/off per account, the JST hour after which one
  // job per day is queued, and the JST day (YYYY-MM-DD) last queued by the schedule.
  autoSync: { enabledSince: Date, enabled: { type: Boolean, default: false }, hour: { type: Number, min: 0, max: 23, default: 9 }, lastQueuedDay: String, lastQueuedJobId: String },
  // Internal markers of an owner Navi action, written in the SAME atomic write as the job enqueue / schedule change it records
  // (operationId of the journal row, and the queued jobId or saved values), so a lost reply is reconciled, never repeated. Never
  // supplied by a request; the native buttons leave them untouched.
  jobOperation: Schema.Types.Mixed, autoSyncOperation: Schema.Types.Mixed,
  // Payment-calendar binding (plan omf-calendar-gmail-build-20261015 §2 S8): the company new bills land in, when it was
  // bound and the company bound before it (an older cycle delivered after a change is offered to both for review).
  organizationId: { type: oid, index: true }, organizationBoundAt: Date, previousOrganizationId: oid,
  // Issuer billing mail read inside the Aplus collector job (B5): the setting and its durable read/error status, written
  // by the collector's receipt so a successful bank run can never mask a failed mail read.
  billingMail: { enabled: { type: Boolean, default: false }, mailbox: String, lastAttemptAt: Date, lastReadAt: Date, lastError: String, lastErrorAt: Date, lastCount: Number },
  // Per-card inbound forwarding address for receipt/invoice PDFs (rcpt-<token>@intake.ohmyfinance.jp).
  // token and tokenHash are select:false so standard account reads never leak the routing address.
  receiptIntake: {
    enabled: { type: Boolean, default: false },
    token: { type: String, select: false },
    tokenHash: { type: String, select: false },
    rotatedAt: Date,
    lastReceivedAt: Date,
    receivedCount: { type: Number, default: 0 }
  },
  accounting: Schema.Types.Mixed,
  commitLease: String, commitLeaseUntil: Date
}, common)
account.index({ ownerId: 1, provider: 1, cardIdentifiers: 1 }, { unique: true })
account.index({ 'receiptIntake.tokenHash': 1 }, { unique: true, sparse: true })

const collector = new Schema({
  ownerId: { type: oid, required: true, index: true }, name: { type: String, required: true },
  tokenHash: { type: String, required: true, unique: true, select: false },
  accountIds: [{ type: oid, required: true }], revokedAt: Date, lastSeenAt: Date,
  // Bank accounts this PC may collect (plan omf-bank-collection-amended-20261018 S2): set only by PUT bank/collectors/:id;
  // the card routes' device.accountIds and the connect/security services never read it.
  bankAccountIds: { type: [oid], default: [] },
  // What this PC declared in its latest card claim (case omf-amex-recent-activity-20261102); an older collector declares nothing and never holds this field. Read by the recent request only.
  capabilities: { type: [String], default: undefined }
}, common)

const batch = new Schema({
  ownerId: { type: oid, required: true, index: true }, accountId: { type: oid, required: true, index: true },
  hash: { type: String, required: true }, originalName: String, bytes: Number,
  provider: { type: String, enum: ['amex', 'aplus'] }, reconciliation: Schema.Types.Mixed,
  encoding: String, parserVersion: String, period: { type: Schema.Types.Mixed, required: true },
  rows: { type: [Schema.Types.Mixed], required: true }, rowCount: Number,
  state: { type: String, default: 'review' }, downloadedAt: Date, collectorId: oid,
  decisions: { type: Schema.Types.Mixed, default: {} },
  mappingPreview: { type: Schema.Types.Mixed },
  sourceReferences: Schema.Types.Mixed,
  // Plan omf-aplus-reconciliation-resolution-20261104: the creation-order rebuild's mark { at, revision, replaced: <previous binding> }
  // (S4/S5) and, on a pending batch, the owner's per-line forecast decisions { <line>: { state: billed|closed, lines, target?, note,
  // at, revision, replaced } } (R5). Mixed, because the strict schema would otherwise drop them.
  sourceReferenceRebuild: Schema.Types.Mixed, forecastResolutions: Schema.Types.Mixed,
  sourceStatus: { type: String, enum: ['pending'] }, sourceFormat: { type: String, enum: ['csv', 'json'] }, sourceCapturedAt: Date,
  finalization: Schema.Types.Mixed,
  // The statement's calendar link state (financeBillService reconcileBill): pending before the first reconciliation,
  // then linked / unbound / due-date-unresolved / review / unauthorized / suppressed with the ids and observations.
  calendar: Schema.Types.Mixed
}, common)
batch.index({ accountId: 1, hash: 1 }, { unique: true })
batch.index({ ownerId: 1, accountId: 1, _id: 1 })

// One issuer billing notice per reading account and Gmail message id (plan omf-calendar-gmail-build-20261015 §2 S8 NEW
// FinanceNotice): the parsed claims and the body hash only — no raw mail body is stored anywhere. `calendar` is the
// durable work state (pending before reconciliation; a stored id is not completion), `versions` every body hash seen for
// the id, `action` the member's explicit review action.
const notice = new Schema({
  ownerId: { type: oid, required: true, index: true }, accountId: { type: oid, required: true }, targetAccountId: oid, organizationId: oid,
  mailId: { type: String, required: true }, threadId: String, mailbox: String,
  issuer: { type: String, enum: ['aplus', 'amex'], required: true }, kind: { type: String, enum: ['bill-confirmed', 'bill-ready'], required: true },
  subject: String, from: String, internalDate: Date, bodySha256: { type: String, required: true },
  authentication: { dkim: String, dmarc: String }, parserVersion: String,
  claims: Schema.Types.Mixed, versions: { type: [new Schema({ bodySha256: String, receivedAt: Date }, { _id: false })], default: [] },
  collectorId: oid, calendar: Schema.Types.Mixed, action: Schema.Types.Mixed, attempts: { type: Number, default: 0 }, lastAttemptAt: Date
}, common)
notice.index({ accountId: 1, mailId: 1 }, { unique: true })

const entry = new Schema({
  ownerId: { type: oid, required: true, index: true }, accountId: { type: oid, required: true, index: true },
  key: { type: String, required: true }, fingerprint: { type: String, required: true, index: true },
  occurrence: Number, coverage: { type: String, required: true },
  importId: { type: oid, required: true }, line: Number,
  transactionId: { type: oid, required: true }, state: { type: String, default: 'reserved' },
  postingOrganizationId: { type: oid }, // server-captured ledger company; unrelated to calendar bills
  draftSnapshot: Schema.Types.Mixed,
  row: { type: Schema.Types.Mixed, required: true }, linkedExisting: { type: Boolean, default: false }
}, common)
entry.index({ accountId: 1, key: 1 }, { unique: true })
entry.index({ transactionId: 1 }, { unique: true })

export const FinancialAccount = (mongoose.models.FinancialAccount as mongoose.Model<mongoose.InferSchemaType<typeof account>>) || mongoose.model('FinancialAccount', account)
export const FinanceCollector = (mongoose.models.FinanceCollector as mongoose.Model<mongoose.InferSchemaType<typeof collector>>) || mongoose.model('FinanceCollector', collector)
export const FinanceImport = (mongoose.models.FinanceImport as mongoose.Model<mongoose.InferSchemaType<typeof batch>>) || mongoose.model('FinanceImport', batch)
export const FinanceEntry = (mongoose.models.FinanceEntry as mongoose.Model<mongoose.InferSchemaType<typeof entry>>) || mongoose.model('FinanceEntry', entry)
export const FinanceNotice = (mongoose.models.FinanceNotice as mongoose.Model<mongoose.InferSchemaType<typeof notice>>) || mongoose.model('FinanceNotice', notice)

export async function initializeFinance() {
  await Promise.all([FinanceInventoryMatch.init(), FinanceMerchantLink.init(), FinancialAccount.init(), FinanceCollector.init(), FinanceImport.init(), FinanceEntry.init(), FinanceNotice.init(), FinanceDraft.init(), FinanceDocument.init(), FinanceReceiptInbox.init(), FinanceReview.init(), FinanceReviewAgent.init(), FinanceHistory.init()])
}
