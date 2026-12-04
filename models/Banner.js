const mongoose = require('mongoose');

const bannerSchema = new mongoose.Schema({
  bannerId: { type: String, required: true, unique: true },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  mediaType: { type: String, enum: ['image', 'video'], default: 'image' },
  imageUrl: { type: String, default: '' },
  videoUrl: { type: String, default: '' },
  mediaUrl: { type: String, default: '' },
  linkUrl: { type: String, default: '' },
  targetRoute: { type: String, default: '' },
  location: {
    type: String,
    enum: [
      'home_top',
      'home_bottom',
      'donate_home_top',
      'daan_category_top',
      'daan_category_bottom',
      'campaign_list_top',
      'following_list_top',
      'campaign_details_bottom',
      'campaigns_page',
      'fundraisers_page',
      'ngos_page',
      'discover_page',
      'profile_page',
      'Home', 'Campaigns', 'Courses', 'DaanTop', 'DaanBottom', 'Membership'
    ],
    default: 'home_top'
  },
  placement: { type: String, default: 'home_top' },
  page: { type: String, default: 'Home Page' },
  position: { type: String, default: 'Top' },
  status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' },
  isSubscriptionActive: { type: Boolean, default: true },
  subscriptionPlan: { type: String, default: 'Standard' },
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null },
  displayOrder: { type: Number, default: 0 },
  source: { type: String, enum: ['admin', 'support_request'], default: 'admin' },
  bannerFor: { type: String, default: '' },
  campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', default: null },
  ngoId: { type: mongoose.Schema.Types.ObjectId, ref: 'NGO', default: null },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  supportId: { type: mongoose.Schema.Types.ObjectId, ref: 'BannerSupportSubscription', default: null },
  bannerRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'BannerRequest', default: null }
}, { timestamps: true });

module.exports = mongoose.model('Banner', bannerSchema);
