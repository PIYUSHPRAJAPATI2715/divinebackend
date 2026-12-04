const mongoose = require('mongoose');

const bannerRequestSchema = new mongoose.Schema({
  requestId: { type: String, required: true, unique: true },
  supportId: { type: mongoose.Schema.Types.ObjectId, ref: 'BannerSupportSubscription', required: true },
  supportCode: { type: String, default: '' },
  planName: { type: String, default: '' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  userRole: { type: String, enum: ['donor', 'ngo', 'corporate', 'teacher', 'student'], default: 'donor' },
  userName: { type: String, default: '' },
  userPhone: { type: String, default: '' },
  userEmail: { type: String, default: '' },
  bannerFor: { type: String, enum: ['Campaign', 'My Profile'], default: 'Campaign' },
  campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', default: null },
  campaignTitle: { type: String, default: '' },
  ngoId: { type: mongoose.Schema.Types.ObjectId, ref: 'NGO', default: null },
  profileTargetId: { type: String, default: '' },
  location: { type: String, required: true, default: 'home_top' },
  locationLabel: { type: String, default: 'Home Screen (Top Banner)' },
  title: { type: String, required: true, trim: true, maxlength: 100 },
  imageUrl: { type: String, required: true },
  redirectLink: { type: String, default: '' },
  status: { type: String, enum: ['Pending Approval', 'Live', 'Rejected', 'Expired'], default: 'Pending Approval' },
  rejectionReason: { type: String, default: '' },
  reviewedBy: { type: String, default: '' },
  reviewedAt: { type: Date, default: null },
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null },
  liveBannerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Banner', default: null }
}, { timestamps: true });

bannerRequestSchema.index({ userId: 1, status: 1, createdAt: -1 });
bannerRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('BannerRequest', bannerRequestSchema);
