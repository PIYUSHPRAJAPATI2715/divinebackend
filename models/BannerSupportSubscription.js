const mongoose = require('mongoose');

const bannerSupportSubscriptionSchema = new mongoose.Schema({
  supportId: { type: String, required: true, unique: true },
  transactionId: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  userRole: { type: String, enum: ['donor', 'ngo', 'corporate', 'teacher', 'student'], default: 'donor' },
  userName: { type: String, default: '' },
  userPhone: { type: String, default: '' },
  userEmail: { type: String, default: '' },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'BannerSupportPlan', required: true },
  planCode: { type: String, default: '' },
  planName: { type: String, required: true },
  iconType: { type: String, default: 'megaphone' },
  amount: { type: Number, required: true },
  durationDays: { type: Number, required: true },
  totalRequestsAllowed: { type: Number, required: true },
  usedRequests: { type: Number, default: 0 },
  paymentMethod: { type: String, default: 'Wallet' },
  gatewayRefId: { type: String, default: '' },
  paymentStatus: { type: String, enum: ['Success', 'Pending', 'Failed', 'Refunded'], default: 'Success' },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  status: { type: String, enum: ['Active', 'Upcoming', 'Expired', 'Cancelled'], default: 'Active' }
}, { timestamps: true });

bannerSupportSubscriptionSchema.index({ userId: 1, status: 1, endDate: -1 });

module.exports = mongoose.model('BannerSupportSubscription', bannerSupportSubscriptionSchema);
