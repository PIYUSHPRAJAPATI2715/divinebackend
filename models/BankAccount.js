const mongoose = require('mongoose');

const bankAccountSchema = new mongoose.Schema({
  accountId: { type: String, required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  ngoId: { type: mongoose.Schema.Types.ObjectId, ref: 'NGO', default: null },
  bankName: { type: String, required: true, trim: true },
  accountNumber: { type: String, required: true, trim: true },
  maskedAccountNumber: { type: String, default: '' },
  last4: { type: String, default: '' },
  accountHolderName: { type: String, required: true, trim: true },
  ifscCode: { type: String, required: true, uppercase: true, trim: true },
  branchName: { type: String, default: '' },
  accountType: {
    type: String,
    enum: ['Current Account', 'Savings Account', 'Current', 'Savings'],
    default: 'Current Account'
  },
  cancelledChequeDoc: { type: String, default: null },
  verificationStatus: {
    type: String,
    enum: ['Pending', 'Verified', 'Rejected'],
    default: 'Pending'
  },
  rejectionReason: { type: String, default: '' },
  isDefault: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });

bankAccountSchema.index({ userId: 1, isDefault: -1 });

module.exports = mongoose.model('BankAccount', bankAccountSchema);
