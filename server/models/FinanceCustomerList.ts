import mongoose, { Schema } from 'mongoose'

const oid = Schema.Types.ObjectId
const counts = new Schema({ read: Number, kept: Number, noCompany: Number, noName: Number }, { _id: false })
const load = new Schema({
  ownerId: { type: oid, required: true },
  source: { type: String, enum: ['command', 'route'], required: true },
  filename: { type: String, required: true }, size: { type: Number, required: true },
  hash: { type: String, required: true }, counts: { type: counts, required: true },
  finishedAt: Date, numberScan: String
}, { timestamps: true })
load.index({ ownerId: 1, finishedAt: -1, _id: -1 })

const row = new Schema({
  ownerId: { type: oid, required: true }, loadId: { type: oid, required: true }, sourceRow: Number,
  column: { type: String, required: true }, name: String, foldedName: String,
  company: String, numberCell: String, number: String, invalidNumber: Boolean, status: String
})
row.index({ ownerId: 1, loadId: 1, column: 1, foldedName: 1, sourceRow: 1 })

export const CustomerListLoad: mongoose.Model<mongoose.InferSchemaType<typeof load>> = mongoose.models.FinanceCustomerListLoad ||
  mongoose.model('FinanceCustomerListLoad', load, 'financecustomerlistloads')
export const CustomerListRow: mongoose.Model<mongoose.InferSchemaType<typeof row>> = mongoose.models.FinanceCustomerListRow ||
  mongoose.model('FinanceCustomerListRow', row, 'financecustomerlistrows')
