const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const NGO = require('../../models/NGO');
const User = require('../../models/User');
const { buildPhoneFilter } = require('../../utils/phone');
const Review = require('../../models/Review');
const Referral = require('../../models/Referral');
const SupportTicket = require('../../models/SupportTicket');
const Coupon = require('../../models/Coupon');
const Notification = require('../../models/Notification');
const Transaction = require('../../models/Transaction');
const Content = require('../../models/Content');
const Campaign = require('../../models/Campaign');
const Teacher = require('../../models/Teacher');
const Course = require('../../models/Course');
const path = require('path');
const fs = require('fs');
const { resolveEntityPhoto, enrichEntityPhotos } = require('../../utils/avatar');
const { calculateNgoDynamicRating } = require('../../utils/rating');

// Helper: Save Base64 file upload (Video or Image)
const saveBase64Media = (base64Str, req, defaultPrefix = 'donor_review_vid') => {
  if (!base64Str || typeof base64Str !== 'string') return '';
  if (!base64Str.startsWith('data:') && !base64Str.includes(';base64,')) {
    return base64Str;
  }
  try {
    let ext = 'mp4';
    let rawData = base64Str;
    const matches = base64Str.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (matches && matches.length === 3) {
      const mime = matches[1];
      if (mime.includes('video/mp4')) ext = 'mp4';
      else if (mime.includes('video/webm')) ext = 'webm';
      else if (mime.includes('video/quicktime')) ext = 'mov';
      else if (mime.includes('image/jpeg')) ext = 'jpg';
      else if (mime.includes('image/png')) ext = 'png';
      else if (mime.includes('image/webp')) ext = 'webp';
      rawData = matches[2];
    }
    const buffer = Buffer.from(rawData, 'base64');
    const filename = `${defaultPrefix}_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
    const uploadsDir = path.join(__dirname, '../../uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
    fs.writeFileSync(path.join(uploadsDir, filename), buffer);
    const protocol = (req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https')) ? 'https' : 'http';
    const host = (req && req.get) ? req.get('host') : 'divinebackend-v5gl.onrender.com';
    return `${protocol}://${host}/uploads/${filename}`;
  } catch (err) {
    return base64Str;
  }
};

const recalculateTargetRating = async (targetType, targetName) => {
  if (!targetType || !targetName) return;
  try {
    const approvedReviews = await Review.find({
      targetName: { $regex: new RegExp(`^${targetName}$`, 'i') },
      type: targetType,
      status: 'Approved'
    });

    const count = approvedReviews.length;
    let avgRating = 0;
    if (count > 0) {
      const sum = approvedReviews.reduce((acc, r) => acc + (Number(r.rating) || 0), 0);
      avgRating = Math.round((sum / count) * 10) / 10;
    }

    if (targetType === 'NGO') {
      await NGO.updateOne(
        { name: { $regex: new RegExp(`^${targetName}$`, 'i') } },
        { $set: { rating: avgRating, reviewsCount: count } }
      );
    } else if (targetType === 'Campaign') {
      await Campaign.updateOne(
        { title: { $regex: new RegExp(`^${targetName}$`, 'i') } },
        { $set: { rating: avgRating, reviewsCount: count } }
      );
    }
  } catch (err) {
    console.warn('Error recalculating target rating:', err.message);
  }
};

// NGO lists
router.get('/ngos', async (req, res) => {
  try {
    const { search } = req.query;
    let query = {
      status: 'Verified',
      organizationType: { $ne: 'Corporate' },
      isRegisteredCompany: { $ne: 'Yes' }
    };

    if (req.user && (req.user._id || req.user.id)) {
      const currentUser = await User.findById(req.user._id || req.user.id);
      if (currentUser) {
        const myNgo = await NGO.findOne({
          $or: [
            { phone: currentUser.phone },
            { email: currentUser.email }
          ]
        });
        if (myNgo) query._id = { $ne: myNgo._id };
        if (currentUser.phone && currentUser.phone.trim()) query.phone = { $ne: currentUser.phone.trim() };
        if (currentUser.email && currentUser.email.trim()) query.email = { $ne: currentUser.email.trim() };
      }
    }
    
    if (search && search.trim()) {
      const trimmedSearch = search.trim();
      const regex = new RegExp(trimmedSearch, 'i');
      query.$or = [
        { name: regex },
        { contactPerson: regex },
        { about: regex }
      ];
      
      // Save to user's search history
      if (req.user && req.user._id) {
        const user = await User.findById(req.user._id);
        if (user) {
          if (!user.searchHistory) user.searchHistory = [];
          user.searchHistory = user.searchHistory.filter(t => t.toLowerCase() !== trimmedSearch.toLowerCase());
          user.searchHistory.unshift(trimmedSearch);
          if (user.searchHistory.length > 10) user.searchHistory.pop();
          await user.save();
        }
      }
    }

    const rawNgos = await NGO.find(query).sort({ createdAt: -1 });
    const ngos = await Promise.all(rawNgos.map(async (n) => {
      const dynamicRating = await calculateNgoDynamicRating(n);
      const photos = enrichEntityPhotos(n, 'ngo');
      return {
        ...n.toObject(),
        rating: dynamicRating.rating,
        ratingValue: dynamicRating.rating,
        averageRating: dynamicRating.rating,
        reviewsCount: dynamicRating.reviewsCount,
        reviewCount: dynamicRating.reviewsCount,
        totalReviews: dynamicRating.reviewsCount,
        ...photos
      };
    }));
    res.json({ status: true, data: ngos });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.get('/ngos/:id', async (req, res) => {
  try {
    const paramId = String(req.params.id || '').trim();
    let ngo = null;
    let matchedUser = null;

    if (mongoose.Types.ObjectId.isValid(paramId)) {
      ngo = await NGO.findById(paramId);
    }
    if (!ngo) {
      ngo = await NGO.findOne({ $or: [{ ngoId: paramId }, ...(mongoose.Types.ObjectId.isValid(paramId) ? [{ userId: paramId }] : [])] });
    }

    // Fallback: follower/following lists often pass User._id — resolve linked NGO (or User profile)
    if (!ngo && mongoose.Types.ObjectId.isValid(paramId)) {
      matchedUser = await User.findById(paramId);
      if (matchedUser && !matchedUser.isDeleted) {
        const orConds = [{ userId: matchedUser._id }];
        if (matchedUser.email && matchedUser.email.trim()) orConds.push({ email: matchedUser.email.trim() });
        if (matchedUser.phone && matchedUser.phone.trim()) orConds.push(buildPhoneFilter(matchedUser.phone.trim()));
        const uOrg = (matchedUser.organizationName || matchedUser.name || '').trim();
        if (uOrg && !['Google User', 'Apple User', 'Divine Partner'].includes(uOrg)) {
          orConds.push({ name: uOrg }, { organizationName: uOrg }, { legalName: uOrg });
        }
        ngo = await NGO.findOne({ $or: orConds });
      }
    }

    if (!ngo && !matchedUser) {
      return res.status(404).json({ status: false, message: 'NGO details not found' });
    }

    // Fetch User model associated with NGO if we only had NGO so far
    let user = matchedUser;
    if (!user && ngo) {
      const userOrConds = [];
      if (ngo.userId) userOrConds.push({ _id: ngo.userId });
      if (ngo.email && ngo.email.trim()) userOrConds.push({ email: ngo.email.trim() });
      if (ngo.phone && ngo.phone.trim()) userOrConds.push(buildPhoneFilter(ngo.phone.trim()));
      if (userOrConds.length > 0) {
        user = await User.findOne({ $or: userOrConds });
      }
    }

    // If follower/following target is a User without a separate NGO collection record, build an NGO-compatible profile object
    if (!ngo && user) {
      const userObj = user.toObject();
      const photos = enrichEntityPhotos(userObj, user.role === 'ngo' ? 'ngo' : 'user');
      const fallbackRating = await calculateNgoDynamicRating(userObj);
      const rawUserAwards = (Array.isArray(user.awardsRecognitions) && user.awardsRecognitions.length > 0)
        ? user.awardsRecognitions
        : (Array.isArray(user.awards) ? user.awards : []);
      const normalizedUserAwards = rawUserAwards.map(a => {
        const docUrl = a.supportingDocument || a.supportingDoc || a.document || a.certificateDoc || '';
        return {
          ...a,
          name: a.name || a.title || 'Excellence Recognition',
          title: a.title || a.name || 'Excellence Recognition',
          awardedBy: a.awardedBy || a.issuingOrg || '',
          issuingOrg: a.issuingOrg || a.awardedBy || '',
          year: String(a.year || ''),
          description: a.description || '',
          document: docUrl,
          certificateDoc: docUrl,
          supportingDocument: docUrl,
          supportingDoc: docUrl
        };
      });

      const fallbackData = {
        ...userObj,
        _id: user._id,
        id: user._id,
        userId: user._id,
        ngoId: null,
        name: user.organizationName || user.name || 'Divine Contributor',
        organizationName: user.organizationName || user.name || 'Divine Contributor',
        contactPerson: user.authorizedPerson || user.name || '',
        about: user.about || user.briefProfile || '',
        ourMission: user.ourMission || '',
        years: user.years || '',
        impactStats: user.impactStats || '',
        rating: fallbackRating.rating,
        ratingValue: fallbackRating.rating,
        averageRating: fallbackRating.rating,
        reviewsCount: fallbackRating.reviewsCount,
        reviewCount: fallbackRating.reviewsCount,
        totalReviews: fallbackRating.reviewsCount,
        reviews: [],
        ratingDistribution: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
        distribution: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
        verification: {
          isRegistrationVerified: Boolean(user.verified),
          panVerified: Boolean(user.panNumber),
          tanVerified: Boolean(user.tanNumber),
          gstVerified: Boolean(user.gstNumber),
          taxExempt12AVerified: Boolean(user.registration12A),
          taxExempt80GVerified: Boolean(user.registration80G),
          darpanVerified: Boolean(user.hasDarpan),
          csr1Verified: Boolean(user.hasCSR1),
          fcraVerified: Boolean(user.hasFCRA),
          documentsStatus: {
            registrationNumber: user.registrationNumber || '',
            panNumber: user.panNumber || '',
            tanNumber: user.tanNumber || '',
            gstNumber: user.gstNumber || '',
            registration12A: user.registration12A || '',
            registration80G: user.registration80G || ''
          }
        },
        transparency: {
          totalCampaigns: user.verifiedCampaignsCount || 0,
          totalDaanReceived: 0,
          totalPayoutsGranted: 0,
          activityProofUploaded: Array.isArray(user.activityProof) && user.activityProof.length > 0,
          activityGallery: user.activityProof || [],
          payoutHistory: []
        },
        awards: normalizedUserAwards,
        awardsRecognitions: normalizedUserAwards,
        awardDetails: normalizedUserAwards,
        ...photos
      };
      return res.json({ status: true, data: fallbackData });
    }

    // 1. Fetch Dynamic Rating & Reviews for this NGO and its campaigns
    const dynamicRating = await calculateNgoDynamicRating(ngo);
    const reviews = dynamicRating.reviews || [];

    const formattedReviews = reviews.map(r => {
      const obj = r.toObject ? r.toObject() : { ...r };
      const vid = obj.video || obj.videoUrl || (Array.isArray(obj.videos) && obj.videos[0]) || '';
      return {
        ...obj,
        _id: obj._id,
        id: obj._id,
        reviewId: obj.reviewId || `REV-${obj._id.toString().slice(-4)}`,
        userName: obj.userName || 'Anonymous Donor',
        userRole: obj.userRole || 'Donor',
        rating: obj.rating || 0,
        comment: obj.comment || '',
        video: vid,
        videoUrl: vid,
        videos: (Array.isArray(obj.videos) && obj.videos.length > 0) ? obj.videos : (vid ? [vid] : []),
        hasVideo: Boolean(vid && vid.trim() !== ''),
        type: obj.type || 'NGO',
        targetName: obj.targetName || ngo.name,
        status: obj.status || 'Approved',
        createdAt: obj.createdAt
      };
    });

    const verification = {
      isRegistrationVerified: !!ngo.registrationNumber && ngo.registrationNumber !== 'REG-PENDING',
      panVerified: user ? !!user.panNumber : false,
      tanVerified: user ? !!user.tanNumber : false,
      gstVerified: user ? !!user.gstNumber : false,
      taxExempt12AVerified: user ? !!user.registration12A : false,
      taxExempt80GVerified: user ? !!user.registration80G : false,
      darpanVerified: user ? !!user.hasDarpan : false,
      csr1Verified: user ? !!user.hasCSR1 : false,
      fcraVerified: user ? !!user.hasFCRA : false,
      documentsStatus: {
        registrationNumber: ngo.registrationNumber,
        panNumber: user?.panNumber || '',
        tanNumber: user?.tanNumber || '',
        gstNumber: user?.gstNumber || '',
        registration12A: user?.registration12A || '',
        registration80G: user?.registration80G || ''
      }
    };

    // 3. Fetch Transparency stats
    const DanDonation = require('../../models/DanDonation');
    const totalDaanResult = await DanDonation.aggregate([
      { $match: { ngoId: ngo._id, paymentStatus: 'Success' } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } }
    ]);
    const totalDaanReceived = totalDaanResult.length > 0 ? totalDaanResult[0].total : 0;

    const totalPayoutsGranted = (ngo.payoutHistory || [])
      .filter(p => p.status === 'Approved')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    const transparency = {
      totalCampaigns: ngo.verifiedCampaignsCount || 0,
      totalDaanReceived,
      totalPayoutsGranted,
      activityProofUploaded: ngo.activityGallery && ngo.activityGallery.length > 0,
      activityGallery: ngo.activityGallery || [],
      payoutHistory: ngo.payoutHistory || []
    };

    // Attach to NGO object safely to prevent frontend breaking changes
    const ngoObj = ngo.toObject();
    const photos = enrichEntityPhotos(ngoObj, 'ngo', user);

    const ratingDist = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    reviews.forEach(r => {
      const star = Math.min(5, Math.max(1, Math.round(r.rating || 0)));
      ratingDist[star] = (ratingDist[star] || 0) + 1;
    });

    ngoObj.rating = dynamicRating.rating;
    ngoObj.ratingValue = dynamicRating.rating;
    ngoObj.averageRating = dynamicRating.rating;
    ngoObj.reviewsCount = dynamicRating.reviewsCount;
    ngoObj.reviewCount = dynamicRating.reviewsCount;
    ngoObj.totalReviews = dynamicRating.reviewsCount;
    ngoObj.reviews = formattedReviews;
    ngoObj.ratingDistribution = ratingDist;
    ngoObj.distribution = ratingDist;
    ngoObj.verification = verification;
    ngoObj.transparency = transparency;
    Object.assign(ngoObj, photos);

    // Resolve and normalize awards & recognitions (with supportingDocument, supportingDoc, document, certificateDoc)
    const rawAwards = (Array.isArray(ngo.awardsRecognitions) && ngo.awardsRecognitions.length > 0)
      ? ngo.awardsRecognitions
      : (Array.isArray(ngo.awards) && ngo.awards.length > 0)
        ? ngo.awards
        : (user && Array.isArray(user.awardsRecognitions) && user.awardsRecognitions.length > 0)
          ? user.awardsRecognitions
          : (user && Array.isArray(user.awards) ? user.awards : []);

    const normalizedAwards = rawAwards.map(a => {
      const docUrl = a.supportingDocument || a.supportingDoc || a.document || a.certificateDoc || '';
      return {
        ...a,
        name: a.name || a.title || 'Excellence Recognition',
        title: a.title || a.name || 'Excellence Recognition',
        awardedBy: a.awardedBy || a.issuingOrg || '',
        issuingOrg: a.issuingOrg || a.awardedBy || '',
        year: String(a.year || ''),
        description: a.description || '',
        document: docUrl,
        certificateDoc: docUrl,
        supportingDocument: docUrl,
        supportingDoc: docUrl
      };
    });

    ngoObj.awards = normalizedAwards;
    ngoObj.awardsRecognitions = normalizedAwards;
    ngoObj.awardDetails = normalizedAwards;

    res.json({ status: true, data: ngoObj });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Notifications
router.get('/notifications', async (req, res) => {
  try {
    let notifications = await Notification.find({ user: req.user._id }).sort({ createdAt: -1 });
    if (notifications.length === 0) {
      const welcome = new Notification({
        user: req.user._id,
        title: 'Welcome to Divine Nakshatra!',
        message: 'Explore verified campaigns, astrogical courses, and sponsor change today.'
      });
      const walletInit = new Notification({
        user: req.user._id,
        title: 'Wallet Activated',
        message: 'Your wallet has been activated with a starting balance of ₹100!'
      });
      await welcome.save();
      await walletInit.save();
      notifications = [walletInit, welcome];
    }
    res.json({ status: true, data: notifications });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/notifications/read', async (req, res) => {
  try {
    await Notification.updateMany({ user: req.user._id }, { isRead: true });
    res.json({ status: true, message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Mark single notification as read
router.post('/notifications/:id/read', async (req, res) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, user: req.user._id },
      { isRead: true },
      { new: true }
    );
    if (!notification) {
      return res.status(404).json({ status: false, message: 'Notification not found' });
    }
    res.json({ status: true, message: 'Notification marked as read', data: notification });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Recent Searches
router.get('/recent-searches', async (req, res) => {
  try {
    const user = await User.findById(req.user._id || req.user.id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    const history = user.searchHistory || [];
    res.json({
      status: true,
      data: history,
      recentSearches: history,
      searches: history
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.delete('/recent-searches', async (req, res) => {
  try {
    const user = await User.findById(req.user._id || req.user.id);
    if (user) {
      user.searchHistory = [];
      await user.save();
    }
    res.json({ status: true, message: 'Search history cleared successfully', data: [] });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/recent-searches', async (req, res) => {
  try {
    const { term } = req.body;
    if (!term || !term.trim()) {
      return res.status(400).json({ status: false, message: 'Search term is required' });
    }
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    if (!user.searchHistory) user.searchHistory = [];
    user.searchHistory = user.searchHistory.filter(t => t.toLowerCase() !== term.trim().toLowerCase());
    user.searchHistory.unshift(term.trim());
    if (user.searchHistory.length > 10) user.searchHistory.pop();
    await user.save();
    res.json({ status: true, data: user.searchHistory });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Coupons
router.get('/coupons', async (req, res) => {
  try {
    let coupons = await Coupon.find({ isActive: true });
    if (coupons.length === 0) {
      const c1 = new Coupon({
        code: 'WELCOME100',
        description: 'Get ₹100 cashback bonus inside your wallet on your first transaction.',
        discountType: 'Flat',
        value: 100,
        expiryDate: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
      });
      const c2 = new Coupon({
        code: 'DIVINE50',
        description: 'Sponsor a cause and get an immediate 50% reward booster matching.',
        discountType: 'Percentage',
        value: 50,
        expiryDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      });
      const c3 = new Coupon({
        code: 'CHARITY20',
        description: 'Unlock 20% discount coupon on spiritual courses catalog.',
        discountType: 'Percentage',
        value: 20,
        expiryDate: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000)
      });
      await c1.save();
      await c2.save();
      await c3.save();
      coupons = [c1, c2, c3];
    }
    const user = await User.findById(req.user._id);
    const claimedCodes = user ? user.couponsClaimed || [] : [];
    const mappedCoupons = coupons.map(c => {
      const obj = c.toObject ? c.toObject() : c;
      if (claimedCodes.includes(obj.code)) {
        obj.isActive = false;
      }
      return obj;
    });
    res.json({ status: true, data: mappedCoupons });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/coupons/claim', async (req, res) => {
  try {
    const { code } = req.body;
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    const coupon = await Coupon.findOne({ code, isActive: true });
    if (!coupon) {
      return res.status(404).json({ status: false, message: 'Invalid or expired coupon code' });
    }
    if (user.couponsClaimed.includes(code)) {
      return res.status(400).json({ status: false, message: 'You have already claimed this coupon' });
    }
    user.couponsClaimed.push(code);
    if (coupon.discountType === 'Flat') {
      user.walletBalance = (user.walletBalance || 0) + coupon.value;
      const tx = new Transaction({
        transactionId: `TXN-${Date.now().toString().slice(-4)}`,
        userId: user._id,
        type: 'Wallet Top-up',
        user: user.name || user.phone,
        amount: Number(coupon.value),
        status: 'Success',
        item: `Coupon Cashback: ${code}`
      });
      await tx.save();
    }
    await user.save();
    const notification = new Notification({
      user: user._id,
      title: 'Coupon Claimed',
      message: `Coupon ${code} claimed successfully! Applied ${coupon.discountType === 'Flat' ? '₹' + coupon.value + ' wallet bonus' : coupon.value + '% reward booster'}.`
    });
    await notification.save();
    res.json({ status: true, message: 'Coupon claimed successfully!', data: user });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Reviews (Supports Text Review + Video Review Upload & Rating)
router.get('/reviews', async (req, res) => {
  try {
    const user = await User.findById(req.user._id || req.user.id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    const reviews = await Review.find({ userName: user.name || user.phone }).sort({ createdAt: -1 });
    const enriched = reviews.map(r => {
      const obj = r.toObject ? r.toObject() : r;
      const vid = obj.videoUrl || '';
      return {
        ...obj,
        videoUrl: vid,
        video: vid,
        video_url: vid
      };
    });
    res.json({ status: true, count: enriched.length, data: enriched, reviews: enriched });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/reviews', async (req, res) => {
  try {
    const { type, targetName, rating, comment, videoUrl, video, video_url } = req.body;
    if (!type || !targetName || !rating || (!comment && !videoUrl && !video && !video_url)) {
      return res.status(400).json({ status: false, message: 'Type, targetName, rating, and either comment or video are required.' });
    }
    const user = await User.findById(req.user._id || req.user.id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }

    const rawVideo = videoUrl || video || video_url;
    const processedVideoUrl = saveBase64Media(rawVideo, req, 'donor_rev_vid');

    const newReview = new Review({
      reviewId: `REV-${Date.now().toString().slice(-4)}`,
      userName: user.name || user.phone || 'Divine Donor',
      userRole: 'Donor',
      type,
      targetName,
      rating: Number(rating),
      comment: comment || '',
      videoUrl: processedVideoUrl,
      status: 'Approved'
    });
    const saved = await newReview.save();

    await recalculateTargetRating(type, targetName);

    const obj = saved.toObject ? saved.toObject() : saved;
    const enriched = {
      ...obj,
      videoUrl: processedVideoUrl,
      video: processedVideoUrl,
      video_url: processedVideoUrl
    };

    res.status(201).json({
      status: true,
      message: 'Review submitted successfully',
      data: enriched,
      review: enriched
    });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
});

// Referrals
router.get('/referrals', async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    const referrals = await Referral.find({ referrerName: user.name || user.phone }).sort({ createdAt: -1 });
    const totalEarnings = referrals
      .filter(r => r.status === 'Completed')
      .reduce((sum, r) => sum + r.rewardAmount, 0);
    res.json({
      status: true,
      data: {
        referralCode: user.referralCode,
        referrals,
        totalEarnings,
        referredCount: referrals.length
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Support Desk Contact Info & FAQs (Synced with Admin -> Content & Support)
router.get('/support-info', async (req, res) => {
  const supportRoutes = require('../support');
  return supportRoutes.handleGetSupportInfo(req, res);
});

router.get('/faqs', async (req, res) => {
  const supportRoutes = require('../support');
  return supportRoutes.handleGetFaqs(req, res);
});

// Help Tickets
router.get('/help-support', async (req, res) => {
  try {
    const tickets = await SupportTicket.find({ user: req.user._id }).sort({ createdAt: -1 });
    const SupportSetting = require('../../models/SupportSetting');
    const adminContentRoutes = require('../admin/content');
    let settings = await SupportSetting.findOne({ key: 'global_support_settings' }).lean();
    if (!settings && typeof adminContentRoutes.ensureInitialContent === 'function') {
      await adminContentRoutes.ensureInitialContent();
      settings = await SupportSetting.findOne({ key: 'global_support_settings' }).lean();
    }
    const activeFaqs = (settings?.faqs || []).filter(f => f && f.isActive !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
    res.json({
      status: true,
      data: tickets,
      tickets,
      supportInfo: settings ? {
        helplinePhone: settings.helplinePhone,
        supportEmail: settings.supportEmail,
        whatsappNumber: settings.whatsappNumber,
        operatingHours: settings.operatingHours,
        officeAddress: settings.officeAddress,
        escalationNote: settings.escalationNote
      } : null,
      faqs: activeFaqs
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/help-support', async (req, res) => {
  try {
    const { subject, message } = req.body;
    if (!subject || !message) {
      return res.status(400).json({ status: false, message: 'Subject and Message are required' });
    }
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(401).json({ status: false, message: 'User not found' });
    }
    const ticket = new SupportTicket({
      ticketId: `TCK-${Date.now().toString().slice(-4)}`,
      user: user._id,
      userName: user.name || 'Divine Donor',
      userPhone: user.phone,
      subject,
      message,
      status: 'Open'
    });
    await ticket.save();
    res.status(201).json({ status: true, message: 'Support ticket submitted successfully', data: ticket });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
});

// Content
router.get('/content/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    
    if (slug === ':slug') {
      return res.status(400).json({ status: false, message: 'Please specify a valid slug parameter (e.g. privacy-policy, terms-conditions, or about-us) in Postman Path Variables.' });
    }

    let page = await Content.findOne({ $or: [{ key: slug }, { slug: slug }] });

    if (!page) {
      let title = '';
      let defaultContent = '';
      let key = '';

      if (slug === 'privacy' || slug === 'privacy-policy') {
        key = 'privacy';
        title = 'Privacy Policy';
        defaultContent = `### 1. Information Collection\nWe collect details you provide directly like phone number, email, and name. Transactions made via your wallet are safely ledgered.\n\n### 2. Sponsoring Protection\nAll donations made on Divine Nakshatra go through verified 12A/80G NGOs to prevent misuse.\n\n### 3. Account Safety\nYou can deactivate or delete your account at any time. Doing so disables your wallet and hides your profile.`;
      } else if (slug === 'terms' || slug === 'terms-conditions' || slug === 'terms-and-conditions') {
        key = 'terms';
        title = 'Terms & Conditions';
        defaultContent = `### 1. Sponsoring Ledger\nBy topup or donating, you agree that transactions are settlements made on verified social campaigns.\n\n### 2. Astrological Courses\nTeachers are independent partners. Review course details, schedules, and curriculum before booking.\n\n### 3. Code of Conduct\nAbuse, falsified campaign setups, and offensive review comments will result in instant account suspension.`;
      } else if (slug === 'about' || slug === 'about-us') {
        key = 'about';
        title = 'About Us';
        defaultContent = `### Sponsoring Astrological and Social Changes\nDivine Nakshatra blends ancient Vedic wisdom with modern social impact. We connect verified astrologers with students, and donors with local NGOs.\n\n### Our Mission\nTo foster an ecosystem of learning, charity, and transparency, powered by dynamic real-time reporting ledgers.`;
      }

      if (key) {
        let existing = await Content.findOne({ key });
        if (existing) {
          existing.slug = slug;
          await existing.save();
          page = existing;
        } else {
          page = new Content({ key, slug, title, content: defaultContent });
          await page.save();
        }
      } else {
        return res.status(404).json({ status: false, message: 'Section content not found' });
      }
    }

    res.json({
      status: true,
      title: page.title,
      content: page.content,
      slug: page.slug,
      key: page.key
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

module.exports = router;
