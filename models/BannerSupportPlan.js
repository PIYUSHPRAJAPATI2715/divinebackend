const mongoose = require('mongoose');

const bannerSupportPlanSchema = new mongoose.Schema({
  planId: { type: String, required: true, unique: true },
  targetRole: {
    type: String,
    enum: ['donor', 'ngo', 'corporate'],
    default: 'donor',
    index: true
  },
  name: { type: String, required: true, trim: true },
  slug: { type: String, default: '' },
  amount: { type: Number, required: true, min: 1 },
  durationDays: { type: Number, required: true, min: 1 },
  bannerRequestLimit: { type: Number, required: true, min: 1 },
  iconType: {
    type: String,
    enum: ['megaphone', 'crown', 'diamond', 'star', 'rocket', 'shield'],
    default: 'megaphone'
  },
  accentColor: { type: String, default: '#7C3AED' },
  description: { type: String, default: '' },
  features: [{ type: String }],
  displayOrder: { type: Number, default: 1 },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });

module.exports = mongoose.model('BannerSupportPlan', bannerSupportPlanSchema);
