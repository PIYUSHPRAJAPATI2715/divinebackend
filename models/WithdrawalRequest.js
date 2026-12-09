const mongoose = require('mongoose');

const withdrawalRequestSchema = new mongoose.Schema({
  requestId: { type: String, required: true, unique: true }, // e.g., WD-1024
  withdrawalType: { type: String, enum: ['NGO Fund', 'Campaign'], default: 'NGO Fund' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  userRole: { type: String, enum: ['donor', 'ngo', 'corporate', 'teacher', 'student'], default: 'ngo' },
  ownerName: { type: String, default: '' },
  ownerEmail: { type: String, default: '' },
  ownerPhone: { type: String, default: '' },
  ngoId: { type: mongoose.Schema.Types.ObjectId, ref: 'NGO', default: null },
  campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', default: null },
  campaignTitle: { type: String, default: '' },
  campaignImage: { type: String, default: '' },
  campaignGoal: { type: Number, default: 0 },
  campaignRaised: { type: Number, default: 0 },
  campaignDonorsCount: { type: Number, default: 0 },
  campaignDaysLeft: { type: Number, default: 0 },
  collectedAmount: { type: Number, default: 0 },
  platformFeePercent: { type: Number, default: 5 },
  platformFeeAmount: { type: Number, default: 0 },
  netPayableAmount: { type: Number, default: 0 },
  requestedAmount: { type: Number, required: true, min: 1 },
  note: { type: String, default: '', maxlength: 500 },
  bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', default: null },
  bankSnapshot: {
    bankName: { type: String, default: '' },
    accountHolderName: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    maskedAccountNumber: { type: String, default: '' },
    last4: { type: String, default: '' },
    ifscCode: { type: String, default: '' },
    accountType: { type: String, default: 'Current Account' },
    verificationStatus: { type: String, default: 'Verified' }
  },
  status: {
    type: String,
    enum: ['Pending Review', 'Approved', 'Transfer Initiated', 'Completed', 'Rejected'],
    default: 'Pending Review'
  },
  rejectionReason: { type: String, default: '' },
  transferReference: { type: String, default: '' },
  adminChecklist: {
    campaignCompletedOrStopped: { type: Boolean, default: true },
    documentsVerified: { type: Boolean, default: true },
    bankAccountVerified: { type: Boolean, default: true },
    noPendingDisputes: { type: Boolean, default: false }
  },
  reviewedBy: { type: String, default: '' },
  submittedAt: { type: Date, default: Date.now },
  approvedAt: { type: Date, default: null },
  transferInitiatedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  rejectedAt: { type: Date, default: null }
}, { timestamps: true });

withdrawalRequestSchema.index({ userId: 1, status: 1, createdAt: -1 });
withdrawalRequestSchema.index({ status: 1, createdAt: -1 });
withdrawalRequestSchema.index({ campaignId: 1 });

module.exports = mongoose.model('WithdrawalRequest', withdrawalRequestSchema);
