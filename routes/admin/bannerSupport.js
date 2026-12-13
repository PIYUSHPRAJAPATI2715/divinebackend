const express = require('express');
const router = express.Router();
const BannerSupportPlan = require('../../models/BannerSupportPlan');
const BannerSupportSubscription = require('../../models/BannerSupportSubscription');
const BannerRequest = require('../../models/BannerRequest');
const Banner = require('../../models/Banner');
const { createAndSendNotification } = require('../../utils/notification');
const {
  normalizePlanRole,
  resolveAppBannerLocation,
  ensureDefaultSupportPlans,
  syncSubscriptionsAndRequests,
  formatSubscription,
  formatBannerRequest
} = require('../../utils/bannerSupportHelper');
const adminBannerRoutes = require('./banners');

// =======================================================
// 1. ADMIN PLAN CONFIGURATION (Basic, Standard, Premium)
// =======================================================

// GET all plans + purchase & revenue stats (optionally filtered by ?targetRole=donor|ngo|corporate)
router.get('/plans', async (req, res) => {
  try {
    await ensureDefaultSupportPlans();
    const { targetRole } = req.query;
    const filter = {};
    if (targetRole && String(targetRole).toLowerCase() !== 'all') {
      filter.targetRole = normalizePlanRole(targetRole);
    }

    const plans = await BannerSupportPlan.find(filter).sort({ targetRole: 1, displayOrder: 1, amount: 1 }).lean();
    const subs = await BannerSupportSubscription.find({ paymentStatus: 'Success' }).lean();

    const ROLE_LABEL_MAP = { donor: 'Individual', ngo: 'NGO / Organization', corporate: 'Corporate' };
    const enrichedPlans = plans.map(plan => {
      const roleKey = plan.targetRole || 'donor';
      const planSubs = subs.filter(s => String(s.planId) === String(plan._id) || s.planCode === plan.planId);
      const totalRevenue = planSubs.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
      return {
        ...plan,
        targetRole: roleKey,
        categoryLabel: ROLE_LABEL_MAP[roleKey] || 'Individual',
        totalPurchases: planSubs.length,
        totalRevenue
      };
    });

    const plansByCategory = {
      donor: enrichedPlans.filter(p => p.targetRole === 'donor'),
      ngo: enrichedPlans.filter(p => p.targetRole === 'ngo'),
      corporate: enrichedPlans.filter(p => p.targetRole === 'corporate')
    };

    res.json({
      status: true,
      count: enrichedPlans.length,
      plans: enrichedPlans,
      data: enrichedPlans,
      plansByCategory
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// POST create a new support plan for a specific category (donor | ngo | corporate)
router.post('/plans', async (req, res) => {
  try {
    const {
      targetRole = 'donor',
      category,
      name,
      amount,
      durationDays,
      bannerRequestLimit,
      iconType = 'megaphone',
      accentColor = '#7C3AED',
      description = '',
      features = [],
      displayOrder = 10,
      isActive = true
    } = req.body;

    if (!name || !amount || !durationDays || !bannerRequestLimit) {
      return res.status(400).json({
        status: false,
        message: 'Name, amount, durationDays, and bannerRequestLimit are required'
      });
    }

    const resolvedRole = normalizePlanRole(category || targetRole || 'donor');
    const planId = `PLAN-${resolvedRole.toUpperCase()}-${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Date.now().toString().slice(-4)}`;
    const plan = new BannerSupportPlan({
      planId,
      targetRole: resolvedRole,
      name: String(name).trim(),
      slug: `${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${resolvedRole}`,
      amount: Number(amount),
      durationDays: Number(durationDays),
      bannerRequestLimit: Number(bannerRequestLimit),
      iconType,
      accentColor,
      description,
      features: Array.isArray(features) ? features : [],
      displayOrder: Number(displayOrder) || 1,
      isActive: Boolean(isActive)
    });

    await plan.save();
    res.status(201).json({ status: true, message: 'Support plan created successfully', data: plan });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
});

// PUT update support plan
router.put('/plans/:id', async (req, res) => {
  try {
    const plan = await BannerSupportPlan.findById(req.params.id);
    if (!plan) return res.status(404).json({ status: false, message: 'Support plan not found' });

    const fields = ['targetRole', 'name', 'amount', 'durationDays', 'bannerRequestLimit', 'iconType', 'accentColor', 'description', 'features', 'displayOrder', 'isActive'];
    fields.forEach(f => {
      if (req.body[f] !== undefined) {
        if (f === 'targetRole') {
          plan.targetRole = normalizePlanRole(req.body[f]);
        } else if (['amount', 'durationDays', 'bannerRequestLimit', 'displayOrder'].includes(f)) {
          plan[f] = Number(req.body[f]);
        } else if (f === 'isActive') {
          plan[f] = Boolean(req.body[f]);
        } else {
          plan[f] = req.body[f];
        }
      }
    });

    await plan.save();
    res.json({ status: true, message: 'Support plan updated successfully', data: plan });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
});

// DELETE support plan
router.delete('/plans/:id', async (req, res) => {
  try {
    const plan = await BannerSupportPlan.findByIdAndDelete(req.params.id);
    if (!plan) return res.status(404).json({ status: false, message: 'Support plan not found' });
    res.json({ status: true, message: 'Support plan deleted successfully' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// =======================================================
// 2. ADMIN PURCHASED SUPPORTS LEDGER
// =======================================================

router.get('/supports', async (req, res) => {
  try {
    await syncSubscriptionsAndRequests();
    const { status, userRole, search } = req.query;

    const allSubs = await BannerSupportSubscription.find().sort({ createdAt: -1 });
    const formatted = allSubs.map(formatSubscription);

    const kpis = {
      totalSupports: formatted.length,
      totalRevenue: formatted.reduce((s, x) => s + (Number(x.amount) || 0), 0),
      activeCount: formatted.filter(s => s.status === 'Active').length,
      expiredCount: formatted.filter(s => s.status === 'Expired').length
    };

    let filtered = formatted;
    if (status && status.toLowerCase() !== 'all') {
      filtered = filtered.filter(s => s.status.toLowerCase() === status.toLowerCase());
    }
    if (userRole && userRole.toLowerCase() !== 'all') {
      filtered = filtered.filter(s => (s.userRole || '').toLowerCase() === userRole.toLowerCase());
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(s =>
        (s.userName || '').toLowerCase().includes(q) ||
        (s.planName || '').toLowerCase().includes(q) ||
        (s.transactionId || '').toLowerCase().includes(q) ||
        (s.supportId || '').toLowerCase().includes(q) ||
        (s.userPhone || '').includes(q)
      );
    }

    res.json({
      status: true,
      kpis,
      count: filtered.length,
      supports: filtered,
      data: filtered
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// =======================================================
// 3. ADMIN BANNER REQUEST APPROVAL / REJECTION QUEUE
// =======================================================

router.get('/requests', async (req, res) => {
  try {
    await syncSubscriptionsAndRequests();
    const { status, location, userRole, search } = req.query;

    const allReqs = await BannerRequest.find().sort({ createdAt: -1 });
    const formatted = allReqs.map(formatBannerRequest);

    const counts = {
      all: formatted.length,
      pending: formatted.filter(r => r.status === 'Pending Approval').length,
      live: formatted.filter(r => r.status === 'Live').length,
      rejected: formatted.filter(r => r.status === 'Rejected').length,
      expired: formatted.filter(r => r.status === 'Expired').length
    };

    let filtered = formatted;
    if (status && status.toLowerCase() !== 'all') {
      const st = status.toLowerCase();
      if (st === 'pending' || st === 'pending approval') {
        filtered = filtered.filter(r => r.status === 'Pending Approval');
      } else {
        filtered = filtered.filter(r => r.status.toLowerCase() === st);
      }
    }
    if (location && location.toLowerCase() !== 'all') {
      filtered = filtered.filter(r => r.location === location);
    }
    if (userRole && userRole.toLowerCase() !== 'all') {
      filtered = filtered.filter(r => (r.userRole || '').toLowerCase() === userRole.toLowerCase());
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(r =>
        (r.title || '').toLowerCase().includes(q) ||
        (r.userName || '').toLowerCase().includes(q) ||
        (r.campaignTitle || '').toLowerCase().includes(q) ||
        (r.requestId || '').toLowerCase().includes(q) ||
        (r.locationLabel || '').toLowerCase().includes(q)
      );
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
});

// APPROVE Banner Request -> Automatically creates/activates live Banner in Banner collection
const handleApproveRequest = async (req, res) => {
  try {
    const bannerReq = await BannerRequest.findById(req.params.id);
    if (!bannerReq) {
      return res.status(404).json({ status: false, message: 'Banner request not found' });
    }

    const support = await BannerSupportSubscription.findById(bannerReq.supportId);
    const now = new Date();
    const startDate = support?.startDate || bannerReq.startDate || now;
    const endDate = support?.endDate || bannerReq.endDate || new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000);

    const locMeta = resolveAppBannerLocation(bannerReq.location);
    const defaultTargetRoute = bannerReq.redirectLink
      ? bannerReq.redirectLink
      : (bannerReq.bannerFor === 'Campaign' && bannerReq.campaignId)
        ? `/campaigns/${bannerReq.campaignId}`
        : (bannerReq.ngoId ? `/ngos/${bannerReq.ngoId}` : '/campaigns');

    let liveBanner = null;
    if (bannerReq.liveBannerId) {
      liveBanner = await Banner.findByIdAndUpdate(
        bannerReq.liveBannerId,
        {
          title: bannerReq.title,
          subtitle: bannerReq.bannerFor === 'Campaign' && bannerReq.campaignTitle
            ? `Campaign: ${bannerReq.campaignTitle}`
            : `Promoted by ${bannerReq.userName || 'Supporter'}`,
          mediaType: 'image',
          imageUrl: bannerReq.imageUrl,
          mediaUrl: bannerReq.imageUrl,
          linkUrl: bannerReq.redirectLink || defaultTargetRoute,
          targetRoute: defaultTargetRoute,
          location: locMeta.id,
          placement: locMeta.id,
          page: locMeta.page,
          position: locMeta.position,
          status: 'Active',
          isSubscriptionActive: true,
          subscriptionPlan: bannerReq.planName || 'Basic Support',
          startDate,
          endDate,
          source: 'support_request',
          bannerFor: bannerReq.bannerFor,
          campaignId: bannerReq.campaignId,
          ngoId: bannerReq.ngoId,
          userId: bannerReq.userId,
          supportId: bannerReq.supportId,
          bannerRequestId: bannerReq._id
        },
        { new: true }
      );
    }

    if (!liveBanner) {
      liveBanner = new Banner({
        bannerId: `BNR-${Date.now().toString().slice(-6)}`,
        title: bannerReq.title,
        subtitle: bannerReq.bannerFor === 'Campaign' && bannerReq.campaignTitle
          ? `Campaign: ${bannerReq.campaignTitle}`
          : `Promoted by ${bannerReq.userName || 'Supporter'}`,
        mediaType: 'image',
        imageUrl: bannerReq.imageUrl,
        mediaUrl: bannerReq.imageUrl,
        linkUrl: bannerReq.redirectLink || defaultTargetRoute,
        targetRoute: defaultTargetRoute,
        location: locMeta.id,
        placement: locMeta.id,
        page: locMeta.page,
        position: locMeta.position,
        status: 'Active',
        isSubscriptionActive: true,
        subscriptionPlan: bannerReq.planName || 'Basic Support',
        startDate,
        endDate,
        displayOrder: 0,
        source: 'support_request',
        bannerFor: bannerReq.bannerFor,
        campaignId: bannerReq.campaignId,
        ngoId: bannerReq.ngoId,
        userId: bannerReq.userId,
        supportId: bannerReq.supportId,
        bannerRequestId: bannerReq._id
      });
      await liveBanner.save();
    }

    bannerReq.status = 'Live';
    bannerReq.rejectionReason = '';
    bannerReq.startDate = startDate;
    bannerReq.endDate = endDate;
    bannerReq.reviewedAt = now;
    bannerReq.reviewedBy = req.user?.name || req.user?.email || 'Admin';
    bannerReq.liveBannerId = liveBanner._id;
    await bannerReq.save();

    if (typeof adminBannerRoutes.invalidateBannerCache === 'function') {
      adminBannerRoutes.invalidateBannerCache();
    }
    try {
      const danRoutes = require('../dan');
      if (typeof danRoutes.invalidateDanCache === 'function') danRoutes.invalidateDanCache();
    } catch (e) {}

    try {
      await createAndSendNotification({
        userId: bannerReq.userId,
        title: 'Banner Approved & Live! ✅',
        body: `Great news! Your banner "${bannerReq.title}" is now Live on ${locMeta.label}.`,
        type: 'banner_request',
        screen: 'banner_requests',
        dataId: String(bannerReq._id)
      });
    } catch (notifErr) {
      console.error('Banner approve notification error:', notifErr.message);
    }

    res.json({
      status: true,
      message: 'Banner request approved and published live on app!',
      data: formatBannerRequest(bannerReq),
      liveBanner
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/requests/:id/approve', handleApproveRequest);
router.post('/requests/:id/approve', handleApproveRequest);

// REJECT Banner Request -> Restores quota if Pending Approval, or deactivates Banner if Live
const handleRejectRequest = async (req, res) => {
  try {
    const reason = String(req.body.rejectionReason || req.body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ status: false, message: 'Rejection reason is required' });
    }

    const bannerReq = await BannerRequest.findById(req.params.id);
    if (!bannerReq) {
      return res.status(404).json({ status: false, message: 'Banner request not found' });
    }

    const prevStatus = bannerReq.status;

    // Deactivate live banner if it was previously approved/live
    if (bannerReq.liveBannerId) {
      await Banner.findByIdAndUpdate(bannerReq.liveBannerId, {
        status: 'Inactive',
        isSubscriptionActive: false
      });
      if (typeof adminBannerRoutes.invalidateBannerCache === 'function') {
        adminBannerRoutes.invalidateBannerCache();
      }
      try {
        const danRoutes = require('../dan');
        if (typeof danRoutes.invalidateDanCache === 'function') danRoutes.invalidateDanCache();
      } catch (e) {}
    }

    // Refund the 1 banner request quota back to support plan if rejecting from Pending Approval
    if (prevStatus === 'Pending Approval' && bannerReq.supportId) {
      const support = await BannerSupportSubscription.findById(bannerReq.supportId);
      if (support && support.usedRequests > 0) {
        support.usedRequests = Math.max(0, support.usedRequests - 1);
        await support.save();
      }
    }

    bannerReq.status = 'Rejected';
    bannerReq.rejectionReason = reason;
    bannerReq.reviewedAt = new Date();
    bannerReq.reviewedBy = req.user?.name || req.user?.email || 'Admin';
    await bannerReq.save();

    try {
      await createAndSendNotification({
        userId: bannerReq.userId,
        title: 'Banner Request Rejected ⚠️',
        body: `Your banner "${bannerReq.title}" was not approved. Reason: ${reason}. You can submit a new banner request.`,
        type: 'banner_request',
        screen: 'banner_requests',
        dataId: String(bannerReq._id)
      });
    } catch (notifErr) {
      console.error('Banner reject notification error:', notifErr.message);
    }

    res.json({
      status: true,
      message: 'Banner request rejected and request quota restored to user.',
      data: formatBannerRequest(bannerReq)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/requests/:id/reject', handleRejectRequest);
router.post('/requests/:id/reject', handleRejectRequest);

module.exports = router;
