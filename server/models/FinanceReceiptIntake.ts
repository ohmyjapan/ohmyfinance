import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId

const receiptInboxSchema = new Schema({
  ownerId: { type: oid, required: true, index: true },
  organizationId: { type: oid, index: true },
  // null = owner-wide catch-all receipt (e.g. general "経費" label) matched across all cards
  accountId: { type: oid, default: null, index: true },
  name: { type: String, required: true },
  mimeType: { type: String, required: true, enum: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'] },
  size: { type: Number, required: true },
  hash: { type: String, required: true },
  kind: { type: String, default: 'invoice', enum: ['receipt', 'invoice', 'shipping', 'other'] },
  source: {
    channel: { type: String, default: 'email_forward', enum: ['email_forward', 'gmail_backfill', 'upload'] },
    recipient: String,
    from: String,
    subject: String,
    messageId: String,
    receivedAt: Date
  },
  status: { type: String, default: 'new', enum: ['new', 'extracted', 'attached', 'ignored'], index: true },
  extraction: Schema.Types.Mixed,
  attached: {
    importId: oid,
    line: Number,
    documentId: oid,
    record: Number,
    confirmedAt: Date
  }
}, { timestamps: true, collection: 'financereceiptinboxes' })

receiptInboxSchema.index({ ownerId: 1, accountId: 1, hash: 1 }, { unique: true })
receiptInboxSchema.index({ ownerId: 1, accountId: 1, status: 1, createdAt: -1 })

export const FinanceReceiptInbox: mongoose.Model<mongoose.InferSchemaType<typeof receiptInboxSchema>> =
  (mongoose.models.FinanceReceiptInbox as any) || mongoose.model('FinanceReceiptInbox', receiptInboxSchema)
