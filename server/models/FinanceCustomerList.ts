import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId
const counts = new Schema({ read: Number, kept: Number, noCompany: Number, noName: Number }, { _id: false })
const load = new Schema({
  ownerId: { type: oid, required: true },
  source: { type: String, enum: ['command', 'route'], required: true },
  filename: { type: String, required: true }, size: { type: Number, required: true },
  hash: { type: String, required: true }, counts: { type: counts, required: true },
  finishedAt: Date, numberScan: String, fitScan: String, fitGeneration: String
}, { timestamps: true })
load.index({ ownerId: 1, finishedAt: -1, _id: -1 })

const row = new Schema({
  ownerId: { type: oid, required: true }, loadId: { type: oid, required: true }, sourceRow: Number,
  column: { type: String, required: true }, name: String, foldedName: String,
  company: String, numberCell: String, number: String, invalidNumber: Boolean, status: String
})
row.index({ ownerId: 1, loadId: 1, column: 1, foldedName: 1, sourceRow: 1 })

const pair = new Schema({
  ownerId: { type: oid, required: true }, label: { type: String, required: true }, cardAccountId: { type: oid, required: true }
}, { timestamps: true })
pair.index({ ownerId: 1, label: 1 }, { unique: true })
export const CustomerListPair: mongoose.Model<mongoose.InferSchemaType<typeof pair>> = mongoose.models.FinanceCustomerListPair ||
  mongoose.model('FinanceCustomerListPair', pair, 'financecustomerlistpairs')

const fit = new Schema({
  ownerId: { type: oid, required: true }, orderId: { type: oid, required: true }, loadId: { type: oid, required: true },
  generation: { type: String, required: true }, state: { type: String, enum: ['one', 'several', 'waiting', 'none'], required: true },
  cardAccountId: { type: String, required: true }, label: String, paymentKey: String, kind: String, name: String,
  date: String, amount: Number, paidUnder: Boolean, payingOrderId: String
})
fit.index({ ownerId: 1, loadId: 1, generation: 1, orderId: 1 }, { unique: true })
export const CustomerListFit: mongoose.Model<mongoose.InferSchemaType<typeof fit>> = mongoose.models.FinanceCustomerListFit ||
  mongoose.model('FinanceCustomerListFit', fit, 'financecustomerlistfits')

export const CustomerListLoad: mongoose.Model<mongoose.InferSchemaType<typeof load>> = mongoose.models.FinanceCustomerListLoad ||
  mongoose.model('FinanceCustomerListLoad', load, 'financecustomerlistloads')
export const CustomerListRow: mongoose.Model<mongoose.InferSchemaType<typeof row>> = mongoose.models.FinanceCustomerListRow ||
  mongoose.model('FinanceCustomerListRow', row, 'financecustomerlistrows')
