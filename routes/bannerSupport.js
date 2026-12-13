const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const NGO = require('../models/NGO');
const Campaign = require('../models/Campaign');
const Transaction = require('../models/Transaction');
const BannerSupportPlan = require('../models/BannerSupportPlan');
const BannerSupportSubscription = require('../models/BannerSupportSubscription');
const BannerRequest = require('../models/BannerRequest');
const { buildPhoneFilter } = require('../utils/phone');
const { ensurePermanentDocUrl } = require('../utils/uploadHelper');
const { createAndSendNotification } = require('../utils/notification');
const {
  APP_BANNER_LOCATIONS,
  normalizePlanRole,
  getRoleHeroConfig,
  getBannerUiRules,
  resolveAppBannerLocation,
  formatDateDDMMMYYYY,
  formatDateRange,
  ensureDefaultSupportPlans,
  computeSubscriptionStatus,
  syncSubscriptionsAndRequests,
  formatSubscription,
  formatBannerRequest
} = require('../utils/bannerSupportHelper');

const requireLoggedInUser = async (req) => {
  if (!req.user) return null;
  const userId = req.user._id || req.user.id;
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return null;
  return User.findById(userId);
};

// Helper to find matching NGO profile for an ngo/corporate user
const findUserNgo = async (user) => {
  if (!user) return null;
  const orConds = [];
  if (user.email) orConds.push({ email: user.email });
  if (user.phone) orConds.push(buildPhoneFilter(user.phone));
  if (orConds.length === 0) return null;
  return NGO.findOne({ $or: orConds });
};

// 1. GET /plans (or /options) — Role-based Banner Support Hero + Category-Specific 3 Admin-Configurable Plans
const handleGetPlans = async (req, res) => {
  try {
    await ensureDefaultSupportPlans();
    const user = await requireLoggedInUser(req);
    const rawRole = req.query.role || user?.role || 'donor';
    const categoryRole = normalizePlanRole(rawRole);
    const heroConfig = getRoleHeroConfig(categoryRole);
    const uiRules = getBannerUiRules(categoryRole);

    const plans = await BannerSupportPlan.find({ isActive: true, targetRole: categoryRole })
      .sort({ displayOrder: 1, amount: 1 })
      .lean();

    const formattedPlans = plans.map(p => ({
      ...p,
      targetRole: p.targetRole || categoryRole,
      categoryLabel: heroConfig.roleLabel,
      durationLabel: `${p.durationDays} Days`,
      requestLimitLabel: `${p.bannerRequestLimit} Banner ${p.bannerRequestLimit === 1 ? 'Request' : 'Requests'}`,
      amountFormatted: `₹${Number(p.amount).toLocaleString('en-IN')}`
    }));

    res.json({
      status: true,
      role: heroConfig.roleKey,
      targetRole: categoryRole,
      roleLabel: heroConfig.roleLabel,
      heroTitle: heroConfig.heroTitle,
      heroSubtitle: heroConfig.heroSubtitle,
      uiRules,
      showBannerForField: uiRules.showBannerForField,
      showRedirectLinkField: uiRules.showRedirectLinkField,
      walletBalance: user ? Number(user.walletBalance || 0) : 0,
      availableBalance: user ? Number(user.walletBalance || 0) : 0,
      plans: formattedPlans,
      data: {
        roleConfig: heroConfig,
        targetRole: categoryRole,
        uiRules,
        walletBalance: user ? Number(user.walletBalance || 0) : 0,
        plans: formattedPlans
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/plans', handleGetPlans);
router.get('/options', handleGetPlans);

// Helper to resolve a plan by Mongo _id, planId, or slug (preferring user's category role)
const findPlanByAnyId = async (identifier, targetRole = null) => {
  if (!identifier) return null;
  const clean = String(identifier).trim();
  if (mongoose.Types.ObjectId.isValid(clean)) {
    const byId = await BannerSupportPlan.findById(clean);
    if (byId) return byId;
  }
  const normalizedRole = targetRole ? normalizePlanRole(targetRole) : null;
  if (normalizedRole) {
    const roleScoped = await BannerSupportPlan.findOne({
      targetRole: normalizedRole,
      $or: [{ planId: clean }, { slug: clean.toLowerCase() }]
    });
    if (roleScoped) return roleScoped;
  }
  return BannerSupportPlan.findOne({
    $or: [{ planId: clean }, { slug: clean.toLowerCase() }]
  });
};

// Helper to calculate immediate start/end dates when purchasing a plan (always immediately Active)
const calculateScheduleDates = async (userId, plan) => {
  const startDate = new Date();
  const endDate = new Date(startDate.getTime() + Number(plan.durationDays) * 24 * 60 * 60 * 1000);
  return { startDate, endDate, status: 'Active' };
};

// 2. GET /summary — Support Summary before confirming payment
router.get('/summary', async (req, res) => {
  try {
    await ensureDefaultSupportPlans();
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const { planId } = req.query;
    const plan = await findPlanByAnyId(planId, user.role);
    if (!plan || !plan.isActive) {
      return res.status(404).json({ status: false, message: 'Support plan not found or inactive' });
    }

    await syncSubscriptionsAndRequests({ userId: user._id });
    const schedule = await calculateScheduleDates(user._id, plan);
    const walletBalance = Number(user.walletBalance || 0);
    const hasSufficientBalance = walletBalance >= Number(plan.amount);

    res.json({
      status: true,
      data: {
        planId: plan._id,
        planCode: plan.planId,
        planName: plan.name,
        iconType: plan.iconType,
        durationDays: plan.durationDays,
        durationLabel: `${plan.durationDays} Days`,
        bannerRequestLimit: plan.bannerRequestLimit,
        amount: plan.amount,
        amountFormatted: `₹${Number(plan.amount).toLocaleString('en-IN')}`,
        paymentMethod: 'Wallet',
        availableBalance: walletBalance,
        hasSufficientBalance,
        shortfall: hasSufficientBalance ? 0 : Number(plan.amount) - walletBalance,
        scheduledStatus: 'Active',
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        validTillFormatted: formatDateDDMMMYYYY(schedule.endDate)
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 3. POST /purchase (or /buy, /subscribe, /pay) — Supports both Wallet & Payment Gateway (Razorpay/UPI/Card/Online)
const handlePurchaseSupport = async (req, res) => {
  try {
    await ensureDefaultSupportPlans();
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const {
      planId,
      planCode,
      paymentMethod,
      paymentMode,
      paymentType,
      gatewayRefId,
      razorpayPaymentId,
      paymentId,
      gatewayTransactionId,
      startImmediately = false
    } = req.body;

    const plan = await findPlanByAnyId(planId || planCode, user.role);
    if (!plan || !plan.isActive) {
      return res.status(404).json({ status: false, message: 'Selected support option not found or inactive' });
    }

    const rawPaymentMethod = String(paymentMethod || paymentMode || paymentType || 'Wallet').trim();
    const pmLower = rawPaymentMethod.toLowerCase();
    const isWalletPayment = pmLower === 'wallet' || pmLower === 'divine wallet' || pmLower === 'wallet_balance';
    const resolvedGatewayRefId = String(gatewayRefId || razorpayPaymentId || paymentId || gatewayTransactionId || '').trim();

    const walletBalance = Number(user.walletBalance || 0);
    const planAmount = Number(plan.amount);

    if (isWalletPayment && walletBalance < planAmount) {
      return res.status(400).json({
        status: false,
        code: 'INSUFFICIENT_WALLET_BALANCE',
        message: `Insufficient wallet balance. Plan costs ₹${planAmount.toLocaleString('en-IN')}, your available balance is ₹${walletBalance.toLocaleString('en-IN')}. Please recharge your wallet.`,
        requiredAmount: planAmount,
        availableBalance: walletBalance,
        shortfall: planAmount - walletBalance
      });
    }

    await syncSubscriptionsAndRequests({ userId: user._id });

    // Deduct from main Wallet Balance ONLY when paying via Wallet (never for Payment Gateway)
    if (isWalletPayment) {
      user.walletBalance = walletBalance - planAmount;
      await user.save();
    }

    const { startDate, endDate, status } = await calculateScheduleDates(user._id, plan);

    const ts = Date.now().toString();
    const supportId = `SUP-${ts.slice(-6)}${Math.floor(10 + Math.random() * 90)}`;
    const transactionId = `NGO${ts.slice(-8)}${Math.floor(10 + Math.random() * 89)}`;

    const subscription = new BannerSupportSubscription({
      supportId,
      transactionId,
      userId: user._id,
      userRole: user.role || 'donor',
      userName: user.organizationName || user.name || 'User',
      userPhone: user.phone || '',
      userEmail: user.email || '',
      planId: plan._id,
      planCode: plan.planId,
      planName: plan.name,
      iconType: plan.iconType,
      amount: planAmount,
      durationDays: plan.durationDays,
      totalRequestsAllowed: plan.bannerRequestLimit,
      usedRequests: 0,
      paymentMethod: rawPaymentMethod || 'Wallet',
      gatewayRefId: resolvedGatewayRefId,
      paymentStatus: 'Success',
      startDate,
      endDate,
      status
    });
    await subscription.save();

    // Log Transaction in global Transaction ledger with accurate payment method
    const donorTypeMap = { corporate: 'Corporate', ngo: 'NGO' };
    const tx = new Transaction({
      transactionId,
      type: 'Banner Support',
      user: user.organizationName || user.name || user.phone || 'User',
      userId: user._id,
      mobile: user.phone || '',
      email: user.email || '',
      donorType: donorTypeMap[user.role] || 'Individual',
      recipient: 'Platform Banner Support',
      recipientType: 'Banner Support',
      item: `${plan.name} (${plan.durationDays} Days, ${plan.bannerRequestLimit} Banner Request${plan.bannerRequestLimit > 1 ? 's' : ''})`,
      amount: planAmount,
      paymentMethod: rawPaymentMethod || 'Wallet',
      gatewayRefId: resolvedGatewayRefId,
      status: 'Success',
      date: new Date(),
      notes: `Support ID: ${supportId} | Method: ${rawPaymentMethod}`
    });
    await tx.save();

    try {
      await createAndSendNotification({
        userId: user._id,
        title: 'Support Successful! 🎉',
        body: `Your ${plan.name} (₹${planAmount.toLocaleString('en-IN')}) via ${rawPaymentMethod} has been activated with ${plan.bannerRequestLimit} Banner Request(s).`,
        type: 'banner_support',
        screen: 'banner_support',
        dataId: String(subscription._id)
      });
    } catch (notifErr) {
      console.error('Banner support purchase notification error:', notifErr.message);
    }

    const formatted = formatSubscription(subscription);
    res.status(201).json({
      status: true,
      message: 'Support Successful! Thank you for supporting our NGO. Your support has been activated.',
      data: {
        ...formatted,
        supportOption: plan.name,
        durationLabel: `${plan.durationDays} Days`,
        bannerRequests: plan.bannerRequestLimit,
        amountPaid: planAmount,
        amountPaidFormatted: `₹${planAmount.toLocaleString('en-IN')}`,
        transactionIdDisplay: `#${transactionId}`,
        paymentMethod: rawPaymentMethod,
        walletDeducted: isWalletPayment ? planAmount : 0,
        remainingWalletBalance: Number(user.walletBalance || 0)
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/purchase', handlePurchaseSupport);
router.post('/buy', handlePurchaseSupport);
router.post('/subscribe', handlePurchaseSupport);
router.post('/pay', handlePurchaseSupport);

// 4. GET /my-supports (or /supports) — List user's supports with All / Active / Expired tabs
const handleGetMySupports = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    await syncSubscriptionsAndRequests({ userId: user._id });

    const allSubs = await BannerSupportSubscription.find({ userId: user._id })
      .sort({ createdAt: -1 });

    const formatted = allSubs.map(formatSubscription);
    const counts = {
      all: formatted.length,
      active: formatted.filter(s => s.status === 'Active').length,
      expired: formatted.filter(s => s.status === 'Expired').length
    };

    const filterStatus = String(req.query.status || 'all').toLowerCase().trim();
    let filtered = formatted;
    if (filterStatus === 'active') {
      filtered = formatted.filter(s => s.status === 'Active');
    } else if (filterStatus === 'expired') {
      filtered = formatted.filter(s => s.status === 'Expired');
    }

    res.json({
      status: true,
      counts,
      count: filtered.length,
      supports: filtered,
      data: filtered
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/my-supports', handleGetMySupports);
router.get('/supports', handleGetMySupports);

// 5. GET /available-supports — Supports eligible for creating a banner request (Change picker)
router.get('/available-supports', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    await syncSubscriptionsAndRequests({ userId: user._id });

    const subs = await BannerSupportSubscription.find({
      userId: user._id,
      status: 'Active'
    }).sort({ endDate: 1 });

    const eligible = subs
      .map(formatSubscription)
      .filter(s => s.remainingRequests > 0);

    const uiRules = getBannerUiRules(user.role);

    res.json({
      status: true,
      count: eligible.length,
      uiRules,
      showBannerForField: uiRules.showBannerForField,
      showRedirectLinkField: uiRules.showRedirectLinkField,
      supports: eligible,
      data: eligible
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 6. GET /locations — 6 Banner Locations for "Select Banner Location" modal
router.get('/locations', (req, res) => {
  res.json({
    status: true,
    count: APP_BANNER_LOCATIONS.length,
    locations: APP_BANNER_LOCATIONS,
    data: APP_BANNER_LOCATIONS
  });
});

// 7. GET /campaigns — Campaigns for "Select Campaign" modal (own campaigns first + active platform campaigns)
router.get('/campaigns', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const { search = '', scope = 'all' } = req.query;
    const ngo = await findUserNgo(user);

    const ownConditions = [{ userId: user._id }];
    if (user.phone) ownConditions.push({ userPhone: user.phone });
    if (ngo) ownConditions.push({ ngoId: ngo._id });

    let query = {};
    if (scope === 'own') {
      query = { $or: ownConditions };
    } else {
      query = {
        $or: [
          ...ownConditions,
          { status: { $in: ['Live', 'Completed'] }, isDeactivated: { $ne: true } }
        ]
      };
    }

    if (search && search.trim()) {
      query = {
        $and: [
          query,
          { title: { $regex: search.trim(), $options: 'i' } }
        ]
      };
    }

    const campaigns = await Campaign.find(query).sort({ createdAt: -1 }).limit(100).lean();

    const mapped = campaigns.map(c => {
      const isOwn = String(c.userId) === String(user._id) || (ngo && String(c.ngoId) === String(ngo._id));
      const now = new Date();
      const isEnded = c.status === 'Completed' || c.isDeactivated || (c.endDate && new Date(c.endDate) < now);
      const displayStatus = isEnded ? 'Ended' : (c.status === 'Live' ? 'Active' : c.status);
      const thumb = (Array.isArray(c.images) && c.images[0]) || c.imageUrl || '';

      return {
        _id: c._id,
        campaignId: c.campaignId,
        title: c.title,
        imageUrl: thumb,
        goal: c.goal,
        raised: c.raised,
        amountDisplay: c.goal,
        status: displayStatus,
        rawStatus: c.status,
        isOwnCampaign: isOwn
      };
    });

    // Sort: user's own active campaigns first
    mapped.sort((a, b) => {
      if (a.isOwnCampaign !== b.isOwnCampaign) return a.isOwnCampaign ? -1 : 1;
      if (a.status === 'Active' && b.status !== 'Active') return -1;
      if (a.status !== 'Active' && b.status === 'Active') return 1;
      return 0;
    });

    res.json({
      status: true,
      count: mapped.length,
      campaigns: mapped,
      data: mapped
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 8. POST /requests — Submit a new Banner Request for Admin Approval
const handleCreateBannerRequest = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const {
      supportId,
      bannerFor = 'Campaign',
      campaignId,
      location = 'home_top',
      imageUrl,
      image,
      bannerImage,
      title,
      redirectLink = ''
    } = req.body;

    // Validate support selection
    let support = null;
    if (supportId) {
      if (mongoose.Types.ObjectId.isValid(supportId)) {
        support = await BannerSupportSubscription.findOne({ _id: supportId, userId: user._id });
      }
      if (!support) {
        support = await BannerSupportSubscription.findOne({ supportId, userId: user._id });
      }
    } else {
      // Fallback: pick first eligible active support
      await syncSubscriptionsAndRequests({ userId: user._id });
      const candidates = await BannerSupportSubscription.find({
        userId: user._id,
        status: 'Active'
      }).sort({ endDate: 1 });
      support = candidates.find(s => (s.totalRequestsAllowed - s.usedRequests) > 0) || null;
    }

    if (!support) {
      return res.status(404).json({
        status: false,
        message: 'No valid Banner Support found. Please purchase a support option first.'
      });
    }

    const currentStatus = computeSubscriptionStatus(support);
    if (currentStatus === 'Expired' || currentStatus === 'Cancelled') {
      return res.status(400).json({
        status: false,
        message: 'Selected Banner Support has expired. Please purchase a new support option.'
      });
    }

    if ((support.usedRequests || 0) >= (support.totalRequestsAllowed || 0)) {
      return res.status(400).json({
        status: false,
        message: 'Banner request limit exhausted for this support plan. Select another support or purchase a new one.'
      });
    }

    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      return res.status(400).json({ status: false, message: 'Banner title is required' });
    }
    if (cleanTitle.length > 100) {
      return res.status(400).json({ status: false, message: 'Banner title cannot exceed 100 characters' });
    }

    const rawImg = imageUrl || image || bannerImage;
    if (!rawImg || typeof rawImg !== 'string' || !rawImg.trim()) {
      return res.status(400).json({ status: false, message: 'Banner image is required (JPG/PNG)' });
    }

    const permanentImageUrl = await ensurePermanentDocUrl(rawImg.trim(), req, 'banner_req');

    const userCategoryRole = normalizePlanRole(user.role);
    const isIndividualUser = userCategoryRole === 'donor';

    let normalizedFor = 'Campaign';
    let effectiveRedirectLink = String(redirectLink || '').trim();

    if (isIndividualUser) {
      // For Individual User: "Banner for" and "Redirect Link" fields are not shown/used on Create Banner Request
      normalizedFor = 'Campaign';
      effectiveRedirectLink = '';
    } else {
      const rawBannerFor = String(bannerFor || 'Campaign').trim();
      const bannerForLower = rawBannerFor.toLowerCase();
      if (bannerForLower.includes('profile') || bannerForLower.includes('ngo')) {
        normalizedFor = 'My Profile';
      } else if (bannerForLower.includes('link') || bannerForLower.includes('url') || bannerForLower.includes('web')) {
        normalizedFor = 'Link';
      } else if (bannerForLower !== 'campaign' && bannerForLower !== '') {
        normalizedFor = rawBannerFor;
      }
    }

    let resolvedCampaign = null;
    let resolvedCampaignTitle = '';
    let resolvedNgo = null;
    let profileTargetId = '';

    if (normalizedFor === 'Campaign') {
      if (!campaignId) {
        return res.status(400).json({ status: false, message: 'Please select a campaign' });
      }
      if (mongoose.Types.ObjectId.isValid(campaignId)) {
        resolvedCampaign = await Campaign.findById(campaignId);
      }
      if (!resolvedCampaign) {
        resolvedCampaign = await Campaign.findOne({ campaignId });
      }
      if (!resolvedCampaign) {
        return res.status(404).json({ status: false, message: 'Selected campaign not found' });
      }
      resolvedCampaignTitle = resolvedCampaign.title;
    } else if (normalizedFor === 'My Profile') {
      resolvedNgo = await findUserNgo(user);
      profileTargetId = resolvedNgo ? String(resolvedNgo._id) : String(user._id);
    }

    const locMeta = resolveAppBannerLocation(location);

    const requestId = `BREQ-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;
    const newReq = new BannerRequest({
      requestId,
      supportId: support._id,
      supportCode: support.supportId,
      planName: support.planName,
      userId: user._id,
      userRole: user.role || 'donor',
      userName: user.organizationName || user.name || 'User',
      userPhone: user.phone || '',
      userEmail: user.email || '',
      bannerFor: normalizedFor,
      campaignId: resolvedCampaign ? resolvedCampaign._id : null,
      campaignTitle: resolvedCampaignTitle,
      ngoId: resolvedNgo ? resolvedNgo._id : null,
      profileTargetId,
      location: locMeta.id,
      locationLabel: locMeta.label,
      title: cleanTitle,
      imageUrl: permanentImageUrl,
      redirectLink: effectiveRedirectLink,
      status: 'Pending Approval',
      startDate: support.startDate,
      endDate: support.endDate
    });

    await newReq.save();

    // Consume 1 banner request slot from the chosen support
    support.usedRequests = (support.usedRequests || 0) + 1;
    await support.save();

    try {
      await createAndSendNotification({
        userId: user._id,
        title: 'Banner Request Submitted! 📢',
        body: `Your banner request "${cleanTitle}" for ${locMeta.label} has been submitted for admin approval.`,
        type: 'banner_request',
        screen: 'banner_requests',
        dataId: String(newReq._id)
      });
    } catch (notifErr) {
      console.error('Banner request submission notification error:', notifErr.message);
    }

    const formatted = formatBannerRequest(newReq);
    res.status(201).json({
      status: true,
      message: 'Banner Request Submitted! Your banner request has been successfully submitted for admin approval.',
      data: {
        ...formatted,
        remainingRequests: Math.max(0, support.totalRequestsAllowed - support.usedRequests)
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/requests', handleCreateBannerRequest);
router.post('/request', handleCreateBannerRequest);

// 9. GET /requests (or /my-requests) — List user's banner requests with All / Pending / Live / Rejected tabs
const handleGetMyRequests = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    await syncSubscriptionsAndRequests({ userId: user._id });

    const allReqs = await BannerRequest.find({ userId: user._id })
      .sort({ createdAt: -1 });

    const formatted = allReqs.map(formatBannerRequest);
    const counts = {
      all: formatted.length,
      pending: formatted.filter(r => r.status === 'Pending Approval').length,
      live: formatted.filter(r => r.status === 'Live').length,
      rejected: formatted.filter(r => r.status === 'Rejected').length,
      expired: formatted.filter(r => r.status === 'Expired').length
    };

    const filterStatus = String(req.query.status || 'all').toLowerCase().trim();
    let filtered = formatted;
    if (filterStatus === 'pending' || filterStatus === 'pending approval' || filterStatus === 'pending_approval') {
      filtered = formatted.filter(r => r.status === 'Pending Approval');
    } else if (filterStatus === 'live' || filterStatus === 'approved') {
      filtered = formatted.filter(r => r.status === 'Live');
    } else if (filterStatus === 'rejected') {
      filtered = formatted.filter(r => r.status === 'Rejected');
    } else if (filterStatus === 'expired') {
      filtered = formatted.filter(r => r.status === 'Expired');
    }

    res.json({
      status: true,
      counts,
      count: filtered.length,
      requests: filtered,
      data: filtered
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/requests', handleGetMyRequests);
router.get('/my-requests', handleGetMyRequests);

// 10. POST/PUT /requests/:id/resubmit — Resubmit a rejected banner request directly (optional convenience)
const handleResubmitRequest = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const existing = await BannerRequest.findOne({ _id: req.params.id, userId: user._id });
    if (!existing) {
      return res.status(404).json({ status: false, message: 'Banner request not found' });
    }
    if (existing.status !== 'Rejected') {
      return res.status(400).json({ status: false, message: 'Only rejected banner requests can be resubmitted' });
    }

    const support = await BannerSupportSubscription.findById(existing.supportId);
    if (!support || computeSubscriptionStatus(support) === 'Expired') {
      return res.status(400).json({ status: false, message: 'Associated support plan has expired' });
    }
    if ((support.usedRequests || 0) >= (support.totalRequestsAllowed || 0)) {
      return res.status(400).json({ status: false, message: 'No remaining request quota on this support plan' });
    }

    if (req.body.title !== undefined) existing.title = String(req.body.title).trim().slice(0, 100);
    if (req.body.redirectLink !== undefined) existing.redirectLink = String(req.body.redirectLink).trim();
    if (req.body.location !== undefined) {
      const locMeta = resolveAppBannerLocation(req.body.location);
      existing.location = locMeta.id;
      existing.locationLabel = locMeta.label;
    }
    const rawImg = req.body.imageUrl || req.body.image || req.body.bannerImage;
    if (rawImg && typeof rawImg === 'string' && rawImg.trim()) {
      existing.imageUrl = await ensurePermanentDocUrl(rawImg.trim(), req, 'banner_req');
    }

    existing.status = 'Pending Approval';
    existing.rejectionReason = '';
    existing.reviewedAt = null;
    existing.reviewedBy = '';
    await existing.save();

    // Re-consume slot since rejection had restored it
    support.usedRequests = (support.usedRequests || 0) + 1;
    await support.save();

    res.json({
      status: true,
      message: 'Banner request resubmitted for admin approval!',
      data: formatBannerRequest(existing)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/requests/:id/resubmit', handleResubmitRequest);
router.put('/requests/:id/resubmit', handleResubmitRequest);

module.exports = router;
