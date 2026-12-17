const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const Campaign = require('../../models/Campaign');
const Notification = require('../../models/Notification');
const User = require('../../models/User');
const NGO = require('../../models/NGO');
const Transaction = require('../../models/Transaction');
const { buildPhoneFilter, findUserByPhone } = require('../../utils/phone');
const { resolveEntityPhoto } = require('../../utils/avatar');
const { syncExpiredCampaigns, calculateDaysLeft, isCampaignExpired } = require('../../utils/campaignHelper');
const { computeCampaignWithdrawalMetrics, ensureUserBankAccounts } = require('../../utils/withdrawalHelper');
const { ensurePermanentDocUrl } = require('../../utils/uploadHelper');

// Detect media extension by checking magic bytes
const detectMediaExtension = (buffer, defaultExt = 'mp4') => {
  if (!buffer || buffer.length < 12) return defaultExt;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'jpg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  const boxType = buffer.toString('ascii', 4, 8);
  if (boxType === 'ftyp') {
    const subType = buffer.toString('ascii', 8, 12);
    if (subType.includes('qt')) return 'mov';
    return 'mp4';
  }
  if (buffer[0] === 0x1A && buffer[1] === 0x45 && buffer[2] === 0xDF && buffer[3] === 0xA3) return 'webm';
  return defaultExt;
};

// Save Base64 file upload (Video or Image)
const saveBase64Media = (base64Str, req, defaultPrefix = 'campaign_review') => {
  if (!base64Str || typeof base64Str !== 'string') return '';
  const trimmed = base64Str.trim();
  if (!trimmed) return '';

  // If already a URL or relative path
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  if (trimmed.startsWith('/uploads/')) {
    const protocol = (req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https')) ? 'https' : 'http';
    const host = (req && req.get) ? req.get('host') : '195.35.20.150:8000';
    return `${protocol}://${host}${trimmed}`;
  }

  try {
    let ext = defaultPrefix.includes('img') ? 'jpg' : 'mp4';
    let rawData = trimmed;
    const matches = trimmed.match(/^data:([A-Za-z0-9-+\/]+);base64,(.+)$/);
    if (matches && matches.length === 3) {
      const mime = matches[1].toLowerCase();
      if (mime.includes('mp4')) ext = 'mp4';
      else if (mime.includes('webm')) ext = 'webm';
      else if (mime.includes('quicktime') || mime.includes('mov')) ext = 'mov';
      else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
      else if (mime.includes('png')) ext = 'png';
      else if (mime.includes('webp')) ext = 'webp';
      rawData = matches[2];
    }

    const buffer = Buffer.from(rawData, 'base64');
    if (!matches) {
      ext = detectMediaExtension(buffer, ext);
    }

    const filename = `${defaultPrefix}_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
    const uploadsDir = path.join(__dirname, '../../uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }
    fs.writeFileSync(path.join(uploadsDir, filename), buffer);
    const protocol = (req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https')) ? 'https' : 'http';
    const host = (req && req.get) ? req.get('host') : '195.35.20.150:8000';
    return `${protocol}://${host}/uploads/${filename}`;
  } catch (err) {
    console.warn('[saveBase64Media] Failed to save media:', err.message);
    return trimmed;
  }
};

const normalizeImageUrl = (urlStr, req) => {
  if (!urlStr || typeof urlStr !== 'string' || urlStr.trim() === '') {
    return 'https://images.unsplash.com/photo-1532629345422-7515f3d16bb6?auto=format&fit=crop&q=80&w=800';
  }
  let clean = urlStr.trim();
  if (clean.startsWith('data:image/')) {
    return saveBase64Media(clean, req, 'camp_img') || clean;
  }
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    if (req && (clean.includes('localhost:') || clean.includes('127.0.0.1:'))) {
      const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const host = req.get('host');
      const parts = clean.split('/uploads/');
      if (parts.length > 1) {
        return `${protocol}://${host}/uploads/${parts[1]}`;
      }
    }
    return clean;
  }
  if (req) {
    const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const host = req.get('host');
    const pathPart = clean.startsWith('/') ? clean : `/${clean}`;
    return `${protocol}://${host}${pathPart}`;
  }
  return clean;
};

// Dynamic Creator Resolver Helper
const resolveCampaignCreator = async (campaign) => {
  let creatorUser = null;
  let creatorNGO = null;

  // 1. Try finding by userId / ngoId / userPhone if stored on campaign
  if (campaign.userId) {
    creatorUser = await User.findById(campaign.userId);
  }
  if (campaign.ngoId) {
    creatorNGO = await NGO.findById(campaign.ngoId);
  }
  if (!creatorUser && !creatorNGO && campaign.userPhone) {
    creatorUser = await findUserByPhone(campaign.userPhone, User);
    creatorNGO = await NGO.findOne(buildPhoneFilter(campaign.userPhone));
  }

  // 2. Try finding by campaign.user (if not generic fallback)
  if (!creatorUser && !creatorNGO && campaign.user && campaign.user !== 'Divine Donor' && campaign.user !== 'Divine Owner') {
    const cleanUser = campaign.user.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    creatorNGO = await NGO.findOne({
      $or: [
        { name: { $regex: new RegExp(`^${cleanUser}$`, 'i') } },
        { organizationName: { $regex: new RegExp(`^${cleanUser}$`, 'i') } }
      ]
    });
    creatorUser = await User.findOne({
      $or: [
        { name: { $regex: new RegExp(`^${cleanUser}$`, 'i') } },
        { organizationName: { $regex: new RegExp(`^${cleanUser}$`, 'i') } }
      ]
    });
  }

  // 3. Try finding by bankDetails holderName if available
  if (!creatorUser && !creatorNGO && campaign.bankDetails && campaign.bankDetails.holderName && campaign.bankDetails.holderName.trim() !== '') {
    const hName = campaign.bankDetails.holderName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    creatorNGO = await NGO.findOne({
      $or: [
        { name: { $regex: new RegExp(hName, 'i') } },
        { bankAccountHolder: { $regex: new RegExp(hName, 'i') } }
      ]
    });
    creatorUser = await User.findOne({
      $or: [
        { name: { $regex: new RegExp(hName, 'i') } }
      ]
    });
  }

  // 4. Fallback: Use stored campaign.user or creator models
  const name = (campaign.user && campaign.user !== 'Divine Donor' && campaign.user !== 'Divine Owner' && campaign.user.trim() !== '') 
    ? campaign.user 
    : (creatorNGO?.name || creatorNGO?.organizationName || creatorUser?.name || creatorUser?.organizationName || 'Divine Organizer');

  const photo = resolveEntityPhoto(creatorNGO || creatorUser, creatorNGO ? 'ngo' : 'user');
  const phone = creatorNGO?.phone || creatorUser?.phone || '';
  const email = creatorNGO?.email || creatorUser?.email || '';
  const role = creatorNGO ? 'ngo' : (creatorUser?.role || 'ngo');
  const id = creatorNGO?._id || creatorUser?._id || campaign._id;
  const address = creatorNGO?.registeredAddress || creatorUser?.registeredAddress || '';

  const profileObj = {
    _id: id,
    name: name,
    organizationName: name,
    phone: phone,
    email: email,
    role: role,
    profilePhoto: photo,
    logo: photo,
    registeredAddress: address
  };

  return {
    name,
    photo,
    profileObj
  };
};

// Get active campaigns
router.get('/campaigns', async (req, res) => {
  try {
    if (req.query.my === 'true' || req.query.user === 'me' || req.query.filter === 'my') {
      return handleMyCampaigns(req, res);
    }

    // Automatically transition expired campaigns to 'Completed'
    await syncExpiredCampaigns();

    const { search, category } = req.query;
    const now = new Date();
    let query = {
      status: 'Live',
      isActive: { $ne: false },
      isVerified: true,
      verificationStatus: 'Approved',
      $or: [
        { endDate: null },
        { endDate: { $exists: false } },
        { endDate: { $gt: now } }
      ]
    };

    if (category && category !== 'All' && category.trim()) {
      query.category = category.trim();
    }
    
    if (search && search.trim()) {
      const trimmedSearch = search.trim();
      const regex = new RegExp(trimmedSearch, 'i');
      query.$and = [
        {
          $or: [
            { title: regex },
            { category: regex },
            { description: regex }
          ]
        }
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

    const campaigns = await Campaign.find(query).sort({ createdAt: -1 });
    const enriched = await Promise.all(campaigns.map(async c => {
      // In-memory safety guard: Filter out any expired campaigns
      if (isCampaignExpired(c, now)) {
        return null;
      }
      const days = calculateDaysLeft(c, now);
      if (days <= 0 && c.endDate && new Date(c.endDate) <= now) {
        return null;
      }

      const rawImages = (Array.isArray(c.images) && c.images.length > 0)
        ? c.images
        : (c.imageUrl ? [c.imageUrl] : []);

      const normalizedImages = rawImages
        .filter(img => typeof img === 'string' && img.trim() !== '')
        .map(img => normalizeImageUrl(img, req));

      const finalImage = (c.imageUrl && typeof c.imageUrl === 'string' && c.imageUrl.trim() !== '')
        ? normalizeImageUrl(c.imageUrl, req)
        : (normalizedImages.length > 0 ? normalizedImages[0] : '');

      const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(c);

      const obj = c.toObject();
      obj.activate = true;
      obj.active = true;
      obj.isActive = true;
      obj.is_active = true;
      obj.activated = true;
      obj.verify = true;
      obj.verified = true;
      obj.isVerified = true;
      obj.is_verified = true;
      obj.verificationStatus = 'Approved';
      obj.daysLeft = days;
      obj.donorsCount = obj.donorsCount || 0;
      obj.imageUrl = finalImage;
      obj.images = normalizedImages.length > 0 ? normalizedImages : (finalImage ? [finalImage] : []);
      obj.user = creatorName;
      obj.userName = creatorName;
      obj.user_name = creatorName;
      obj.creatorName = creatorName;
      obj.creator_name = creatorName;
      obj.fundraiserName = creatorName;
      obj.fundraiser_name = creatorName;
      obj.fundraiser = creatorName;
      obj.userImage = creatorPhoto;
      obj.user_image = creatorPhoto;
      obj.userLogo = creatorPhoto;
      obj.profilePhoto = creatorPhoto;
      obj.creatorImage = creatorPhoto;
      obj.creatorPhoto = creatorPhoto;
      obj.fundraiserImage = creatorPhoto;
      obj.fundraiser_image = creatorPhoto;
      obj.fundraiserLogo = creatorPhoto;
      obj.fundraiserPhoto = creatorPhoto;
      obj.userProfile = creatorProfile;
      obj.creatorProfile = creatorProfile;
      obj.fundraiserProfile = creatorProfile;

      return obj;
    }));

    res.json({ status: true, data: enriched.filter(Boolean) });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Get single campaign
router.get('/campaigns/:id', async (req, res) => {
  try {
    await syncExpiredCampaigns();
    const campaign = await Campaign.findById(req.params.id);
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const userId = req.user ? (req.user._id || req.user.id) : null;
    const isOwner = userId && (
      (campaign.userId && campaign.userId.toString() === userId.toString()) ||
      (req.user && req.user.role === 'admin')
    );
    if ((campaign.isActive === false || campaign.status === 'Inactive') && !isOwner) {
      return res.status(404).json({ status: false, message: 'Campaign is inactive or unavailable' });
    }
    if ((campaign.status === 'Pending' || campaign.isVerified === false) && !isOwner) {
      return res.status(404).json({ status: false, message: 'Campaign is pending verification and not yet published' });
    }

    // Fetch recent successful transactions for this campaign
    const recentTransactions = await Transaction.find({
      type: 'Donation',
      item: campaign.title,
      status: 'Success'
    })
    .sort({ date: -1 })
    .limit(10);

    const recentDonors = await Promise.all(recentTransactions.map(async tx => {
      const donorUser = await User.findOne({
        $or: [
          { name: tx.user },
          { phone: tx.mobile },
          { phone: tx.mobile ? tx.mobile.replace('+91', '').trim() : '' }
        ]
      });
      const photo = resolveEntityPhoto(donorUser, 'user');
      return {
        name: tx.user || 'Anonymous Donor',
        amount: tx.amount,
        date: tx.date,
        profilePhoto: photo,
        userImage: photo,
        donorImage: photo,
        image: photo
      };
    }));

    // Attach to campaign object safely to prevent frontend breaking changes
    const campaignObj = campaign.toObject();

    const isCampaignVerified = Boolean(campaign.isVerified === true || campaign.status === 'Live' || campaign.status === 'Completed');
    const isCampaignActive = Boolean(campaign.isActive !== false && campaign.status !== 'Inactive');

    campaignObj.activate = isCampaignActive;
    campaignObj.active = isCampaignActive;
    campaignObj.isActive = isCampaignActive;
    campaignObj.is_active = isCampaignActive;
    campaignObj.activated = isCampaignActive;

    campaignObj.verify = isCampaignVerified;
    campaignObj.verified = isCampaignVerified;
    campaignObj.isVerified = isCampaignVerified;
    campaignObj.is_verified = isCampaignVerified;
    campaignObj.verificationStatus = campaign.status === 'Rejected' 
      ? 'Rejected' 
      : (isCampaignVerified ? 'Approved' : (campaign.verificationStatus || 'Pending'));

    // Look up creator dynamic profile info
    const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(campaign);

    const now = new Date();
    const isExpired = isCampaignExpired(campaign, now);
    const days = calculateDaysLeft(campaign, now);
    if (isExpired && campaignObj.status === 'Live') {
      campaignObj.status = 'Completed';
    }
    campaignObj.daysLeft = days;
    campaignObj.isCompleted = isExpired || campaignObj.status === 'Completed';
    campaignObj.isExpired = isExpired;

    const rawImages = (Array.isArray(campaignObj.images) && campaignObj.images.length > 0)
      ? campaignObj.images
      : (campaignObj.imageUrl ? [campaignObj.imageUrl] : []);

    const normalizedImages = rawImages
      .filter(img => typeof img === 'string' && img.trim() !== '')
      .map(img => normalizeImageUrl(img, req));

    const finalImage = (campaignObj.imageUrl && typeof campaignObj.imageUrl === 'string' && campaignObj.imageUrl.trim() !== '')
      ? normalizeImageUrl(campaignObj.imageUrl, req)
      : (normalizedImages.length > 0 ? normalizedImages[0] : '');

    campaignObj.imageUrl = finalImage;
    campaignObj.images = normalizedImages.length > 0 ? normalizedImages : (finalImage ? [finalImage] : []);

    campaignObj.user = creatorName;
    campaignObj.userName = creatorName;
    campaignObj.user_name = creatorName;
    campaignObj.creatorName = creatorName;
    campaignObj.creator_name = creatorName;
    campaignObj.fundraiserName = creatorName;
    campaignObj.fundraiser_name = creatorName;
    campaignObj.fundraiser = creatorName;
    campaignObj.userImage = creatorPhoto;
    campaignObj.user_image = creatorPhoto;
    campaignObj.userLogo = creatorPhoto;
    campaignObj.profilePhoto = creatorPhoto;
    campaignObj.creatorImage = creatorPhoto;
    campaignObj.creatorPhoto = creatorPhoto;
    campaignObj.fundraiserImage = creatorPhoto;
    campaignObj.fundraiser_image = creatorPhoto;
    campaignObj.fundraiserLogo = creatorPhoto;
    campaignObj.fundraiserPhoto = creatorPhoto;
    campaignObj.userProfile = creatorProfile;
    campaignObj.creatorProfile = creatorProfile;
    campaignObj.fundraiserProfile = creatorProfile;
    campaignObj.daysLeft = days;
    campaignObj.donorsCount = campaignObj.donorsCount || 0;
    campaignObj.imageUrl = finalImage;

    campaignObj.mobile = campaign.mobile || campaign.beneficiaryMobile || '';
    campaignObj.email = campaign.email || campaign.beneficiaryEmail || '';
    campaignObj.beneficiaryMobile = campaignObj.mobile;
    campaignObj.beneficiaryEmail = campaignObj.email;
    campaignObj.identityDocs = campaign.identityDocs || [];
    campaignObj.medicalDocs = campaign.medicalDocs || [];
    campaignObj.verificationDocs = campaign.verificationDocs || [];
    campaignObj.recentDonors = recentDonors;
    campaignObj.recent_donors = recentDonors;
    campaignObj.donorsList = recentDonors;
    campaignObj.donors_list = recentDonors;
    campaignObj.donors = recentDonors;
    campaignObj.recentDonations = recentDonors;
    campaignObj.recent_donations = recentDonors;

    res.json({
      status: true,
      data: campaignObj,
      recentDonors: recentDonors,
      recent_donors: recentDonors,
      donorsList: recentDonors,
      donors: recentDonors,
      recentDonations: recentDonors
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// My Campaigns API (Campaigns created by the authenticated logged-in user or NGO)
const handleMyCampaigns = async (req, res) => {
  try {
    if (!req.user || (!req.user._id && !req.user.id)) {
      return res.json({
        status: true,
        count: 0,
        totalCampaigns: 0,
        totalRaised: '₹0',
        totalRaisedAmount: 0,
        totalGetAmount: 0,
        totalReceivedAmount: 0,
        totalGoal: '₹0',
        totalGoalAmount: 0,
        totalTargetAmount: 0,
        totalDonorsCount: 0,
        myCampaigns: [],
        campaigns: [],
        data: []
      });
    }

    const userId = req.user._id || req.user.id;
    const dbUser = await User.findById(userId);
    if (!dbUser) {
      return res.json({
        status: true,
        count: 0,
        totalCampaigns: 0,
        totalRaised: '₹0',
        totalRaisedAmount: 0,
        totalGetAmount: 0,
        totalReceivedAmount: 0,
        totalGoal: '₹0',
        totalGoalAmount: 0,
        totalTargetAmount: 0,
        totalDonorsCount: 0,
        myCampaigns: [],
        campaigns: [],
        data: []
      });
    }

    // Query strictly for campaigns where userId equals the authenticated user's _id
    const queryConditions = [{ userId: dbUser._id }];
    if (dbUser.ngoId) {
      queryConditions.push({ ngoId: dbUser.ngoId });
    } else if (dbUser.role === 'ngo') {
      const cleanPhone = (dbUser.phone || '').trim();
      const cleanEmail = (dbUser.email || '').trim().toLowerCase();
      const ngoOr = [];
      if (cleanPhone && cleanPhone.length > 5) ngoOr.push({ phone: cleanPhone });
      if (cleanEmail && cleanEmail.length > 3 && !cleanEmail.endsWith('@example.com')) ngoOr.push({ email: cleanEmail });
      if (ngoOr.length > 0) {
        const dbNGO = await NGO.findOne({ $or: ngoOr });
        if (dbNGO) {
          queryConditions.push({ ngoId: dbNGO._id });
        }
      }
    }

    let query = { $or: queryConditions };

    await syncExpiredCampaigns();

    const myCampaigns = await Campaign.find(query).sort({ createdAt: -1 });

    let totalRaisedNum = 0;
    let totalGoalNum = 0;
    let totalDonors = 0;

    const enriched = await Promise.all(myCampaigns.map(async c => {
      const now = new Date();
      const isExpired = isCampaignExpired(c, now);
      const days = calculateDaysLeft(c, now);
      const isMarkedReadCompleted = Boolean(c.deactivationMarkedAsRead === true);
      let currentStatus = c.status;
      if (isExpired && currentStatus === 'Live') {
        currentStatus = 'Completed';
      }
      if (isMarkedReadCompleted) {
        currentStatus = 'Completed';
      }

      const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(c);

      const rawRaised = String(c.raised || '0').replace(/[^0-9.]/g, '');
      const rawGoal = String(c.goal || '0').replace(/[^0-9.]/g, '');
      const raisedNum = parseFloat(rawRaised) || 0;
      const goalNum = parseFloat(rawGoal) || 0;
      const donorsCountNum = Number(c.donorsCount || 0);

      totalRaisedNum += raisedNum;
      totalGoalNum += goalNum;
      totalDonors += donorsCountNum;

      const obj = c.toObject();
      obj.daysLeft = days;
      obj.donorsCount = donorsCountNum;

      const isRejected = Boolean(c.status === 'Rejected' || c.verificationStatus === 'Rejected');
      const isCompleted = Boolean(isExpired || currentStatus === 'Completed' || isMarkedReadCompleted);
      const isDeactivated = Boolean(c.isDeactivated === true && !isMarkedReadCompleted && !isCompleted);
      const isCampaignVerified = Boolean(c.isVerified === true || c.status === 'Live' || isCompleted);
      const isCampaignActive = Boolean(c.isActive !== false && c.status !== 'Inactive' && !isDeactivated && !isRejected && !isCompleted);

      let finalStatus = currentStatus;
      if (isRejected) {
        finalStatus = 'Rejected';
      } else if (isCompleted) {
        finalStatus = 'Completed';
      } else if (isDeactivated) {
        finalStatus = 'Deactivated';
      }

      obj.status = finalStatus;
      obj.isCompleted = isCompleted;
      obj.isExpired = isExpired;
      obj.activate = isCampaignActive;
      obj.active = isCampaignActive;
      obj.isActive = isCampaignActive;
      obj.is_active = isCampaignActive;
      obj.activated = isCampaignActive;

      obj.verify = isCampaignVerified && !isRejected;
      obj.verified = isCampaignVerified && !isRejected;
      obj.isVerified = isCampaignVerified && !isRejected;
      obj.is_verified = isCampaignVerified && !isRejected;
      obj.verificationStatus = isRejected ? 'Rejected' : (isCampaignVerified ? 'Approved' : (c.verificationStatus || 'Pending'));
      obj.verification_status = obj.verificationStatus;
      obj.rejectionReason = c.rejectionReason || '';
      obj.rejection_reason = c.rejectionReason || '';
      obj.isDeactivated = isDeactivated;
      obj.deactivationReason = c.deactivationReason || '';
      obj.deactivation_reason = c.deactivationReason || '';
      obj.deactivationMarkedAsRead = Boolean(c.deactivationMarkedAsRead);
      obj.deactivation_marked_as_read = Boolean(c.deactivationMarkedAsRead);
      obj.deactivatedAt = c.deactivatedAt || null;
      obj.deactivationReadAt = c.deactivationReadAt || null;

      obj.raised = c.raised || `₹${raisedNum.toLocaleString('en-IN')}`;
      obj.raisedAmount = raisedNum;
      obj.getAmount = raisedNum;
      obj.totalGetAmount = raisedNum;
      obj.amountRaised = raisedNum;

      obj.goal = c.goal || `₹${goalNum.toLocaleString('en-IN')}`;
      obj.goalAmount = goalNum;
      obj.targetAmount = goalNum;

      obj.user = creatorName;
      obj.userName = creatorName;
      obj.user_name = creatorName;
      obj.creatorName = creatorName;
      obj.creator_name = creatorName;
      obj.fundraiserName = creatorName;
      obj.fundraiser_name = creatorName;
      obj.fundraiser = creatorName;
      obj.userImage = creatorPhoto;
      obj.user_image = creatorPhoto;
      obj.userLogo = creatorPhoto;
      obj.profilePhoto = creatorPhoto;
      obj.creatorImage = creatorPhoto;
      obj.creatorPhoto = creatorPhoto;
      obj.fundraiserImage = creatorPhoto;
      obj.fundraiser_image = creatorPhoto;
      obj.fundraiserLogo = creatorPhoto;
      obj.fundraiserPhoto = creatorPhoto;
      obj.userProfile = creatorProfile;
      obj.creatorProfile = creatorProfile;
      obj.fundraiserProfile = creatorProfile;

      const myRawImages = (Array.isArray(c.images) && c.images.length > 0)
        ? c.images
        : (c.imageUrl ? [c.imageUrl] : []);

      const myNormalizedImages = myRawImages
        .filter(img => typeof img === 'string' && img.trim() !== '')
        .map(img => normalizeImageUrl(img, req));

      const myFinalImage = (c.imageUrl && typeof c.imageUrl === 'string' && c.imageUrl.trim() !== '')
        ? normalizeImageUrl(c.imageUrl, req)
        : (myNormalizedImages.length > 0 ? myNormalizedImages[0] : '');

      obj.imageUrl = myFinalImage;
      obj.images = myNormalizedImages.length > 0 ? myNormalizedImages : (myFinalImage ? [myFinalImage] : []);

      obj.mobile = c.mobile || c.beneficiaryMobile || '';
      obj.email = c.email || c.beneficiaryEmail || '';
      obj.beneficiaryMobile = obj.mobile;
      obj.beneficiaryEmail = obj.email;
      obj.identityDocs = c.identityDocs || [];
      obj.medicalDocs = c.medicalDocs || [];
      obj.verificationDocs = c.verificationDocs || [];

      const wdMetrics = await computeCampaignWithdrawalMetrics(c);
      obj.collectedAmount = wdMetrics.collectedAmount;
      obj.platformFeePercent = wdMetrics.platformFeePercent;
      obj.platformFeeAmount = wdMetrics.platformFeeAmount;
      obj.netPayableAmount = wdMetrics.netPayableAmount;
      obj.remainingWithdrawable = wdMetrics.remainingWithdrawable;
      obj.isWithdrawalEligible = wdMetrics.isWithdrawalEligible;
      obj.withdrawalEligible = wdMetrics.isWithdrawalEligible;
      obj.withdrawalEligibilityNote = 'Eligible when target is reached or campaign is stopped.';

      return obj;
    }));

    // Status tab filtering (Active vs Completed vs Stopped)
    let finalEnrichedList = enriched;
    if (req.query.status && req.query.status.trim() !== '' && req.query.status.toLowerCase() !== 'all') {
      const targetStatus = req.query.status.trim().toLowerCase();
      if (targetStatus === 'active' || targetStatus === 'live') {
        finalEnrichedList = enriched.filter(item => item.status === 'Live' && item.isActive === true && !item.isDeactivated && !item.isCompleted);
      } else if (targetStatus === 'completed') {
        finalEnrichedList = enriched.filter(item => item.status === 'Completed' || item.isCompleted === true || item.deactivationMarkedAsRead === true);
      } else if (targetStatus === 'stopped' || targetStatus === 'deactivated' || targetStatus === 'inactive') {
        finalEnrichedList = enriched.filter(item => item.isDeactivated === true && !item.deactivationMarkedAsRead);
      } else if (targetStatus === 'rejected') {
        finalEnrichedList = enriched.filter(item => item.status === 'Rejected');
      } else if (targetStatus === 'pending') {
        finalEnrichedList = enriched.filter(item => item.status === 'Pending');
      } else {
        finalEnrichedList = enriched.filter(item => (item.status || '').toLowerCase() === targetStatus);
      }
    }

    res.json({
      status: true,
      count: finalEnrichedList.length,
      totalRaised: `₹${totalRaisedNum.toLocaleString('en-IN')}`,
      totalRaisedAmount: totalRaisedNum,
      totalGetAmount: totalRaisedNum,
      totalReceivedAmount: totalRaisedNum,
      totalGoal: `₹${totalGoalNum.toLocaleString('en-IN')}`,
      totalGoalAmount: totalGoalNum,
      totalTargetAmount: totalGoalNum,
      totalDonorsCount: totalDonors,
      myCampaigns: finalEnrichedList,
      campaigns: finalEnrichedList,
      data: finalEnrichedList
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/campaigns/my', handleMyCampaigns);
router.get('/my-campaigns', handleMyCampaigns);

// Raise campaign
router.post('/campaigns', async (req, res) => {
  try {
    const { title, category, description, goal, imageUrl, oneTimeOrMonthly, endDate, images, video, documents, bankDetails } = req.body;
    if (!title || !goal) {
      return res.status(400).json({ status: false, message: 'Title and Goal amount are required' });
    }

    const cleanTitle = String(title).trim();
    if (!cleanTitle) {
      return res.status(400).json({ status: false, message: 'Title cannot be empty' });
    }

    const escapedTitle = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const titleRegex = new RegExp(`^\\s*${escapedTitle}\\s*$`, 'i');

    const dbUser = await User.findById(req.user.id || req.user._id);

    // 1. Check if same user already submitted this campaign
    const userConditions = [];
    if (dbUser?._id) userConditions.push({ userId: dbUser._id });
    if (dbUser?.phone) userConditions.push({ userPhone: dbUser.phone });
    if (userConditions.length > 0) {
      const userDuplicate = await Campaign.findOne({
        title: titleRegex,
        $or: userConditions
      });
      if (userDuplicate) {
        return res.status(400).json({
          status: false,
          message: `You have already submitted a campaign with the title "${cleanTitle}".`
        });
      }
    }

    // 2. Check platform-wide duplicate (active or pending review)
    const platformDuplicate = await Campaign.findOne({
      title: titleRegex,
      status: { $in: ['Live', 'Pending'] }
    });
    if (platformDuplicate) {
      return res.status(400).json({
        status: false,
        message: `A campaign with the title "${cleanTitle}" already exists or is pending admin review. Please use a unique title.`
      });
    }
    
    const rawInputImage = (imageUrl && typeof imageUrl === 'string') 
      ? imageUrl.trim() 
      : ((req.body.image && typeof req.body.image === 'string') 
        ? req.body.image.trim() 
        : ((req.body.coverImage && typeof req.body.coverImage === 'string') 
          ? req.body.coverImage.trim() 
          : ''));

    const rawImagesList = Array.isArray(images) 
      ? images 
      : (Array.isArray(req.body.photos) ? req.body.photos : (rawInputImage ? [rawInputImage] : []));

    const validImages = rawImagesList
      .filter(img => typeof img === 'string' && img.trim() !== '')
      .map(img => normalizeImageUrl(img, req));

    const finalCoverImage = rawInputImage 
      ? normalizeImageUrl(rawInputImage, req) 
      : (validImages.length > 0 ? validImages[0] : '');

    if (!finalCoverImage) {
      return res.status(400).json({ status: false, message: 'Campaign image is required. Please upload or provide a cover image URL.' });
    }

    const creatorName = (dbUser && dbUser.name && dbUser.name.trim() !== '') 
      ? dbUser.name 
      : (dbUser && dbUser.organizationName && dbUser.organizationName.trim() !== '') 
        ? dbUser.organizationName 
        : (req.body.user && req.body.user.trim() !== '' ? req.body.user : (dbUser?.phone || 'Divine User'));

    const ngo = await NGO.findOne({ $or: [{ phone: dbUser?.phone }, { email: dbUser?.email }] });

    const beneficiaryMobile = req.body.mobile || req.body.beneficiaryMobile || req.body.phone || '';
    const beneficiaryEmail = req.body.email || req.body.beneficiaryEmail || '';

    const rawIdentityDocs = req.body.identityDocs || [];
    const rawMedicalDocs = req.body.medicalDocs || [];
    const rawVerificationDocs = req.body.verificationDocs || [];

    const resolveDocArray = async (arr, prefix) => {
      const list = Array.isArray(arr) ? arr : (arr ? [arr] : []);
      return Promise.all(list.map(d => (typeof d === 'string' && d.trim()) ? ensurePermanentDocUrl(d.trim(), req, prefix) : d));
    };

    const identityDocs = await resolveDocArray(rawIdentityDocs, 'id_doc');
    const medicalDocs = await resolveDocArray(rawMedicalDocs, 'med_doc');
    const rawDocList = Array.isArray(documents) ? documents : (documents ? [documents] : []);
    const permDocuments = await resolveDocArray(rawDocList, 'camp_doc');
    const verificationDocs = Array.isArray(rawVerificationDocs) && rawVerificationDocs.length > 0
      ? await resolveDocArray(rawVerificationDocs, 'ver_doc')
      : (permDocuments.length > 0 ? permDocuments : [...identityDocs, ...medicalDocs]);

    const normalizedBankDetails = (bankDetails && typeof bankDetails === 'object') ? {
      holderName: bankDetails.holderName || bankDetails.accountHolderName || bankDetails.bankAccountHolder || '',
      accountNumber: bankDetails.accountNumber || bankDetails.bankAccountNumber || '',
      bankName: bankDetails.bankName || '',
      ifscCode: String(bankDetails.ifscCode || bankDetails.ifsc || bankDetails.bankIFSC || '').toUpperCase()
    } : ((req.body.bankAccountNumber || req.body.accountNumber) ? {
      holderName: req.body.bankAccountHolder || req.body.accountHolderName || req.body.holderName || '',
      accountNumber: req.body.bankAccountNumber || req.body.accountNumber || '',
      bankName: req.body.bankName || '',
      ifscCode: String(req.body.bankIFSC || req.body.ifscCode || '').toUpperCase()
    } : null);

    const permImages = await resolveDocArray(validImages.length > 0 ? validImages : [finalCoverImage], 'camp_img');
    const permVideo = (video && typeof video === 'string' && video.trim()) ? await ensurePermanentDocUrl(video.trim(), req, 'camp_vid') : null;

    const newCampaign = new Campaign({
      campaignId: `CMP-${Date.now().toString().slice(-4)}`,
      title: cleanTitle,
      user: creatorName,
      userId: dbUser ? dbUser._id : null,
      ngoId: ngo ? ngo._id : null,
      userPhone: dbUser ? dbUser.phone : '',
      mobile: beneficiaryMobile,
      email: beneficiaryEmail,
      beneficiaryMobile: beneficiaryMobile,
      beneficiaryEmail: beneficiaryEmail,
      category: category || 'General Support',
      description: description || '',
      imageUrl: permImages[0] || finalCoverImage,
      goal: `₹${Number(goal).toLocaleString()}`,
      raised: '₹0',
      oneTimeOrMonthly: oneTimeOrMonthly || 'One-Time',
      status: 'Pending',
      isActive: false,
      isVerified: false,
      verificationStatus: 'Pending',
      donorsCount: 0,
      endDate: endDate || null,
      images: permImages,
      video: permVideo,
      documents: permDocuments,
      identityDocs: identityDocs,
      medicalDocs: medicalDocs,
      verificationDocs: verificationDocs,
      bankDetails: normalizedBankDetails
    });
    
    await newCampaign.save();

    if (dbUser && normalizedBankDetails?.accountNumber && normalizedBankDetails?.bankName) {
      await ensureUserBankAccounts(dbUser, ngo);
    }
    
    try {
      const { createAndSendNotification } = require('../../utils/notification');
      await createAndSendNotification({
        userId: req.user._id || req.user.id,
        title: 'Campaign Submitted for Review! 📝',
        body: `Your fundraising campaign "${title}" has been submitted for review. It will go live once verified and approved by admin.`,
        type: 'campaign',
        screen: 'campaign_details',
        dataId: String(newCampaign._id)
      });
    } catch (notifErr) {
      console.error('Campaign creation notification error:', notifErr.message);
    }
    
    const campObj = newCampaign.toObject();
    campObj.mobile = beneficiaryMobile;
    campObj.email = beneficiaryEmail;
    campObj.beneficiaryMobile = beneficiaryMobile;
    campObj.beneficiaryEmail = beneficiaryEmail;
    campObj.identityDocs = identityDocs;
    campObj.medicalDocs = medicalDocs;
    campObj.verificationDocs = verificationDocs;
    campObj.activate = false;
    campObj.active = false;
    campObj.isActive = false;
    campObj.is_active = false;
    campObj.activated = false;
    campObj.verify = false;
    campObj.verified = false;
    campObj.isVerified = false;
    campObj.is_verified = false;
    campObj.verificationStatus = 'Pending';
    campObj.status = 'Pending';

    res.status(201).json({ 
      status: true, 
      message: 'Campaign submitted for review successfully. It will be published upon admin approval.', 
      data: campObj,
      campaign: campObj,
      ...campObj
    });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
});

// Deactivate campaign handler (Owner only, keeps in my-campaigns with isActive: false, hides from other users)
const handleDeactivateCampaign = async (req, res) => {
  try {
    const campaignId = req.params.id || req.body.campaignId || req.body.id;
    if (!campaignId) {
      return res.status(400).json({ status: false, message: 'Campaign ID is required' });
    }

    let campaign = await Campaign.findById(campaignId).catch(() => null);
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId });
    }
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const userId = req.user ? (req.user._id || req.user.id) : null;
    if (!userId) {
      return res.status(401).json({ status: false, message: 'Authentication required' });
    }

    const dbUser = await User.findById(userId);
    let dbNGO = null;
    if (dbUser) {
      dbNGO = await NGO.findOne({
        $or: [
          { phone: dbUser.phone },
          { email: dbUser.email }
        ]
      });
    }

    const isOwner = (
      (campaign.userId && campaign.userId.toString() === userId.toString()) ||
      (campaign.userPhone && dbUser && campaign.userPhone === dbUser.phone) ||
      (dbNGO && campaign.ngoId && campaign.ngoId.toString() === dbNGO._id.toString()) ||
      (dbUser && dbUser.role === 'admin')
    );

    if (!isOwner) {
      return res.status(403).json({
        status: false,
        message: 'Access denied: You can only deactivate your own campaign'
      });
    }

    const deactivationReason = req.body.reason || req.body.deactivationReason || req.body.deactivationNote || req.body.notes || '';

    campaign.isActive = false;
    campaign.isDeactivated = true;
    campaign.deactivationReason = deactivationReason;
    campaign.deactivatedAt = new Date();
    campaign.deactivationMarkedAsRead = false;
    campaign.deactivationReadAt = null;

    if (campaign.status === 'Live') {
      campaign.previousStatus = campaign.status;
    }
    campaign.status = 'Inactive';
    await campaign.save();

    if (dbUser && campaign.bankDetails?.accountNumber && campaign.bankDetails?.bankName) {
      await ensureUserBankAccounts(dbUser);
    }

    const isCampaignVerified = Boolean(campaign.isVerified === true || campaign.status === 'Live' || campaign.previousStatus === 'Live');

    const campObj = campaign.toObject();
    const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(campObj);

    campObj.activate = false;
    campObj.active = false;
    campObj.isActive = false;
    campObj.is_active = false;
    campObj.activated = false;
    campObj.isDeactivated = true;
    campObj.deactivationReason = deactivationReason;
    campObj.deactivation_reason = deactivationReason;
    campObj.deactivatedAt = campaign.deactivatedAt;
    campObj.deactivationMarkedAsRead = false;
    campObj.deactivation_marked_as_read = false;
    campObj.verify = isCampaignVerified;
    campObj.verified = isCampaignVerified;
    campObj.isVerified = isCampaignVerified;
    campObj.is_verified = isCampaignVerified;
    campObj.verificationStatus = campaign.status === 'Rejected' ? 'Rejected' : (isCampaignVerified ? 'Approved' : (campaign.verificationStatus || 'Pending'));
    campObj.verification_status = campObj.verificationStatus;
    campObj.status = 'Deactivated';
    campObj.user = creatorName;
    campObj.userName = creatorName;
    campObj.userImage = creatorPhoto;
    campObj.profilePhoto = creatorPhoto;
    campObj.userProfile = creatorProfile;

    res.json({
      status: true,
      message: 'Campaign deactivated successfully. It will remain in your campaigns list until reviewed and acknowledged by admin.',
      reason: deactivationReason,
      deactivationReason: deactivationReason,
      isDeactivated: true,
      deactivationMarkedAsRead: false,
      activate: false,
      active: false,
      isActive: false,
      verify: isCampaignVerified,
      isVerified: isCampaignVerified,
      data: campObj,
      campaign: campObj,
      ...campObj
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

// Activate campaign handler
const handleActivateCampaign = async (req, res) => {
  try {
    const campaignId = req.params.id || req.body.campaignId || req.body.id;
    if (!campaignId) {
      return res.status(400).json({ status: false, message: 'Campaign ID is required' });
    }

    let campaign = await Campaign.findById(campaignId).catch(() => null);
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId });
    }
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const userId = req.user ? (req.user._id || req.user.id) : null;
    if (!userId) {
      return res.status(401).json({ status: false, message: 'Authentication required' });
    }

    const dbUser = await User.findById(userId);
    let dbNGO = null;
    if (dbUser) {
      dbNGO = await NGO.findOne({
        $or: [
          { phone: dbUser.phone },
          { email: dbUser.email }
        ]
      });
    }

    const isOwner = (
      (campaign.userId && campaign.userId.toString() === userId.toString()) ||
      (campaign.userPhone && dbUser && campaign.userPhone === dbUser.phone) ||
      (dbNGO && campaign.ngoId && campaign.ngoId.toString() === dbNGO._id.toString()) ||
      (dbUser && dbUser.role === 'admin')
    );

    if (!isOwner) {
      return res.status(403).json({
        status: false,
        message: 'Access denied: You can only activate your own campaign'
      });
    }

    campaign.isActive = true;
    if (campaign.status === 'Inactive') {
      campaign.status = (campaign.isVerified || campaign.previousStatus === 'Live') ? 'Live' : 'Pending';
    }
    await campaign.save();

    if (dbUser && campaign.bankDetails?.accountNumber && campaign.bankDetails?.bankName) {
      await ensureUserBankAccounts(dbUser);
    }

    const isCampaignVerified = Boolean(campaign.isVerified === true || campaign.status === 'Live');

    const campObj = campaign.toObject();
    const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(campObj);

    campObj.activate = true;
    campObj.active = true;
    campObj.isActive = true;
    campObj.is_active = true;
    campObj.activated = true;
    campObj.verify = isCampaignVerified;
    campObj.verified = isCampaignVerified;
    campObj.isVerified = isCampaignVerified;
    campObj.is_verified = isCampaignVerified;
    campObj.verificationStatus = campaign.status === 'Rejected' ? 'Rejected' : (isCampaignVerified ? 'Approved' : (campaign.verificationStatus || 'Pending'));
    campObj.user = creatorName;
    campObj.userName = creatorName;
    campObj.userImage = creatorPhoto;
    campObj.profilePhoto = creatorPhoto;
    campObj.userProfile = creatorProfile;

    res.json({
      status: true,
      message: 'Campaign activated successfully.',
      activate: true,
      active: true,
      isActive: true,
      verify: isCampaignVerified,
      isVerified: isCampaignVerified,
      data: campObj,
      campaign: campObj,
      ...campObj
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

// Update campaign route handler
const handleUpdateCampaign = async (req, res) => {
  try {
    const campaignId = req.params.id;
    let campaign = await Campaign.findById(campaignId).catch(() => null);
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId });
    }
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const userId = req.user ? (req.user._id || req.user.id) : null;
    const dbUser = userId ? await User.findById(userId) : null;

    if (dbUser && campaign.userId && campaign.userId.toString() !== dbUser._id.toString()) {
      if (dbUser.role !== 'admin') {
        return res.status(403).json({ status: false, message: 'Access denied: You are not authorized to update this campaign' });
      }
    }

    const {
      title, category, description, goal, imageUrl, oneTimeOrMonthly,
      endDate, images, video, documents, bankDetails, status
    } = req.body;

    if (title !== undefined) campaign.title = title;
    if (category !== undefined) campaign.category = category;
    if (description !== undefined) campaign.description = description;
    if (goal !== undefined) {
      const numGoal = typeof goal === 'number' ? goal : Number(String(goal).replace(/[^0-9]/g, ''));
      if (!isNaN(numGoal) && numGoal > 0) {
        campaign.goal = `₹${numGoal.toLocaleString('en-IN')}`;
      } else {
        campaign.goal = String(goal);
      }
    }
    if (oneTimeOrMonthly !== undefined) campaign.oneTimeOrMonthly = oneTimeOrMonthly;
    if (endDate !== undefined) campaign.endDate = endDate;
    if (status !== undefined) campaign.status = status;
    if (video !== undefined) campaign.video = video;
    if (documents !== undefined) campaign.documents = documents;
    if (bankDetails !== undefined && bankDetails && typeof bankDetails === 'object') {
      campaign.bankDetails = {
        holderName: bankDetails.holderName || bankDetails.accountHolderName || bankDetails.bankAccountHolder || '',
        accountNumber: bankDetails.accountNumber || bankDetails.bankAccountNumber || '',
        bankName: bankDetails.bankName || '',
        ifscCode: String(bankDetails.ifscCode || bankDetails.ifsc || bankDetails.bankIFSC || '').toUpperCase()
      };
    }

    if (req.body.mobile !== undefined || req.body.beneficiaryMobile !== undefined || req.body.phone !== undefined) {
      const bMobile = req.body.mobile || req.body.beneficiaryMobile || req.body.phone || '';
      campaign.mobile = bMobile;
      campaign.beneficiaryMobile = bMobile;
    }
    if (req.body.email !== undefined || req.body.beneficiaryEmail !== undefined) {
      const bEmail = req.body.email || req.body.beneficiaryEmail || '';
      campaign.email = bEmail;
      campaign.beneficiaryEmail = bEmail;
    }
    if (req.body.identityDocs !== undefined) {
      campaign.identityDocs = Array.isArray(req.body.identityDocs) ? req.body.identityDocs : (req.body.identityDocs ? [req.body.identityDocs] : []);
    }
    if (req.body.medicalDocs !== undefined) {
      campaign.medicalDocs = Array.isArray(req.body.medicalDocs) ? req.body.medicalDocs : (req.body.medicalDocs ? [req.body.medicalDocs] : []);
    }
    if (req.body.verificationDocs !== undefined) {
      campaign.verificationDocs = Array.isArray(req.body.verificationDocs) ? req.body.verificationDocs : (req.body.verificationDocs ? [req.body.verificationDocs] : []);
    }

    if (req.body.activate !== undefined || req.body.isActive !== undefined || req.body.active !== undefined) {
      const activeVal = Boolean(req.body.activate ?? req.body.isActive ?? req.body.active);
      campaign.isActive = activeVal;
      if (!activeVal && campaign.status === 'Live') {
        campaign.previousStatus = campaign.status;
        campaign.status = 'Inactive';
      } else if (activeVal && campaign.status === 'Inactive') {
        campaign.status = (campaign.isVerified || campaign.previousStatus === 'Live') ? 'Live' : 'Pending';
      }
    }

    if (req.body.isVerified !== undefined || req.body.verify !== undefined) {
      if (dbUser && dbUser.role === 'admin') {
        campaign.isVerified = Boolean(req.body.isVerified ?? req.body.verify);
        campaign.verificationStatus = campaign.isVerified ? 'Approved' : 'Pending';
      }
    }

    const rawUpdateCover = (imageUrl && typeof imageUrl === 'string')
      ? imageUrl.trim()
      : ((req.body.image && typeof req.body.image === 'string')
        ? req.body.image.trim()
        : ((req.body.coverImage && typeof req.body.coverImage === 'string')
          ? req.body.coverImage.trim()
          : ''));

    const rawUpdateImages = Array.isArray(images)
      ? images
      : (Array.isArray(req.body.photos) ? req.body.photos : (rawUpdateCover ? [rawUpdateCover] : []));

    let validImages = rawUpdateImages
      .filter(img => typeof img === 'string' && img.trim() !== '')
      .map(img => normalizeImageUrl(img, req));

    if (rawUpdateCover) {
      campaign.imageUrl = normalizeImageUrl(rawUpdateCover, req);
      if (validImages.length === 0) validImages.push(campaign.imageUrl);
    }
    if (validImages.length > 0) {
      campaign.images = validImages;
      if (!campaign.imageUrl) campaign.imageUrl = validImages[0];
    }

    await campaign.save();

    if (dbUser && campaign.bankDetails?.accountNumber && campaign.bankDetails?.bankName) {
      await ensureUserBankAccounts(dbUser);
    }

    const campaignObj = campaign.toObject();
    const rawImages = (Array.isArray(campaignObj.images) && campaignObj.images.length > 0)
      ? campaignObj.images
      : [campaignObj.imageUrl || 'https://images.unsplash.com/photo-1532629345422-7515f3d16bb6?auto=format&fit=crop&q=80&w=800'];

    const normalizedImages = rawImages
      .filter(img => typeof img === 'string' && img.trim() !== '')
      .map(img => normalizeImageUrl(img, req));

    const finalImage = normalizedImages.length > 0
      ? normalizedImages[0]
      : normalizeImageUrl(campaignObj.imageUrl, req);

    const { name: creatorName, photo: creatorPhoto, profileObj: creatorProfile } = await resolveCampaignCreator(campaignObj);

    let days = campaignObj.daysLeft || 30;
    if (campaignObj.endDate) {
      const diffTime = new Date(campaignObj.endDate) - new Date();
      days = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
    }

    const isCampaignVerified = Boolean(campaign.isVerified === true || campaign.status === 'Live' || campaign.status === 'Completed');
    const isCampaignActive = Boolean(campaign.isActive !== false && campaign.status !== 'Inactive');

    campaignObj.activate = isCampaignActive;
    campaignObj.active = isCampaignActive;
    campaignObj.isActive = isCampaignActive;
    campaignObj.is_active = isCampaignActive;
    campaignObj.activated = isCampaignActive;

    campaignObj.verify = isCampaignVerified;
    campaignObj.verified = isCampaignVerified;
    campaignObj.isVerified = isCampaignVerified;
    campaignObj.is_verified = isCampaignVerified;
    campaignObj.verificationStatus = campaign.status === 'Rejected' 
      ? 'Rejected' 
      : (isCampaignVerified ? 'Approved' : (campaign.verificationStatus || 'Pending'));

    campaignObj.imageUrl = finalImage;
    campaignObj.images = normalizedImages;
    campaignObj.user = creatorName;
    campaignObj.userName = creatorName;
    campaignObj.creatorName = creatorName;
    campaignObj.fundraiserName = creatorName;
    campaignObj.userImage = creatorPhoto;
    campaignObj.userProfile = creatorProfile;
    campaignObj.daysLeft = days;

    campaignObj.mobile = campaign.mobile || campaign.beneficiaryMobile || '';
    campaignObj.email = campaign.email || campaign.beneficiaryEmail || '';
    campaignObj.beneficiaryMobile = campaignObj.mobile;
    campaignObj.beneficiaryEmail = campaignObj.email;
    campaignObj.identityDocs = campaign.identityDocs || [];
    campaignObj.medicalDocs = campaign.medicalDocs || [];
    campaignObj.verificationDocs = campaign.verificationDocs || [];

    res.json({
      status: true,
      message: 'Campaign updated successfully',
      data: campaignObj,
      ...campaignObj
    });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
};

// Helper to format review objects with video and user keys for mobile/flutter
const formatReviewResponse = (r) => {
  const obj = r.toObject ? r.toObject() : { ...r };
  const rawVid = obj.video || obj.videoUrl || (Array.isArray(obj.videos) && obj.videos[0]) || '';
  const vidList = (Array.isArray(obj.videos) && obj.videos.length > 0)
    ? obj.videos
    : (rawVid ? [rawVid] : []);

  const userPic = obj.userImage || obj.profilePhoto || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&q=80&w=400';
  const uName = obj.userName || obj.name || 'Supporter';
  const uRole = obj.userRole || obj.role || 'Donor';
  const cmt = obj.comment || obj.review || obj.message || '';

  return {
    ...obj,
    _id: obj._id,
    id: obj._id,
    userName: uName,
    name: uName,
    userRole: uRole,
    role: uRole,
    userImage: userPic,
    profilePhoto: userPic,
    avatar: userPic,
    comment: cmt,
    review: cmt,
    message: cmt,
    rating: Number(obj.rating) || 5,
    video: rawVid,
    videoUrl: rawVid,
    videos: vidList,
    hasVideo: Boolean(rawVid && rawVid.trim() !== ''),
    createdAt: obj.createdAt || new Date().toISOString(),
    updatedAt: obj.updatedAt || new Date().toISOString()
  };
};

// Get reviews for a specific campaign
const handleGetCampaignReviews = async (req, res) => {
  try {
    const campaignId = req.params.id;
    let campaign = await Campaign.findById(campaignId).catch(() => null);
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId });
    }

    const targetName = campaign ? campaign.title : campaignId;
    const Review = require('../../models/Review');

    const queryFilter = {
      type: 'Campaign',
      status: 'Approved'
    };

    if (campaign) {
      queryFilter.$or = [
        { campaignId: campaign._id },
        { targetName: { $regex: new RegExp(`^${campaign.title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } }
      ];
    } else {
      queryFilter.targetName = { $regex: new RegExp(`^${campaignId.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
    }

    const reviews = await Review.find(queryFilter).sort({ createdAt: -1 });

    const total = reviews.length;
    let averageRating = 0;
    const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };

    if (total > 0) {
      const sum = reviews.reduce((acc, r) => {
        const star = Math.min(5, Math.max(1, Math.round(r.rating)));
        distribution[star] = (distribution[star] || 0) + 1;
        return acc + r.rating;
      }, 0);
      averageRating = Math.round((sum / total) * 10) / 10;
    }

    const formattedReviews = reviews.map(formatReviewResponse);

    res.json({
      status: true,
      campaignId: campaign ? campaign._id : campaignId,
      campaignTitle: campaign ? campaign.title : targetName,
      averageRating,
      totalReviews: total,
      ratingDistribution: distribution,
      reviews: formattedReviews,
      data: formattedReviews
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

// Post a review for a specific campaign (supports video upload and video key)
const handlePostCampaignReview = async (req, res) => {
  try {
    const campaignId = req.params.id;
    let campaign = await Campaign.findById(campaignId).catch(() => null);
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId });
    }
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const {
      rating,
      comment,
      review,
      message,
      videoUrl,
      video,
      videos,
      media,
      userName,
      name,
      userRole,
      role,
      userImage,
      profilePhoto
    } = req.body;

    // Support video from video, videoUrl, media, or videos array
    const rawVideo = video || videoUrl || media || (Array.isArray(videos) && videos[0]) || '';
    const processedVideo = saveBase64Media(rawVideo, req, 'camp_rev_vid');

    let processedVideos = [];
    if (Array.isArray(videos) && videos.length > 0) {
      processedVideos = videos.map((v, i) => saveBase64Media(v, req, `camp_rev_vid_${i}`)).filter(Boolean);
    } else if (processedVideo) {
      processedVideos = [processedVideo];
    }

    const finalComment = (comment || review || message || '').trim();
    let numRating = Number(rating);

    // If rating is omitted but video is provided, default to 5 stars
    if (!rating || isNaN(numRating) || numRating < 1 || numRating > 5) {
      if (processedVideo || processedVideos.length > 0) {
        numRating = 5;
      } else {
        return res.status(400).json({ status: false, message: 'Rating (1-5) is required' });
      }
    }

    // Must provide either comment or video
    if (!finalComment && !processedVideo && processedVideos.length === 0) {
      return res.status(400).json({ status: false, message: 'Please provide either a review comment or video' });
    }

    const userId = req.user ? (req.user._id || req.user.id) : null;
    const dbUser = userId ? await User.findById(userId) : null;

    const finalUserName = dbUser
      ? (dbUser.name || dbUser.organizationName || 'Verified User')
      : (userName || name || 'Anonymous Supporter');

    const finalUserRole = dbUser
      ? (dbUser.role === 'donor' ? 'Donor' : dbUser.role === 'student' ? 'Student' : 'User')
      : (userRole || role || 'User');

    const finalUserPhoto = dbUser
      ? resolveEntityPhoto(dbUser)
      : (userImage || profilePhoto || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&q=80&w=400');

    const Review = require('../../models/Review');
    const newReview = new Review({
      reviewId: `REV-${Date.now().toString().slice(-6)}`,
      userName: finalUserName,
      userRole: finalUserRole,
      userImage: finalUserPhoto,
      profilePhoto: finalUserPhoto,
      type: 'Campaign',
      targetName: campaign.title,
      campaignId: campaign._id,
      campaign: campaign.title,
      userId: dbUser ? dbUser._id : null,
      rating: numRating,
      comment: finalComment || (processedVideo ? 'Video Review' : 'Great campaign!'),
      video: processedVideo,
      videoUrl: processedVideo,
      videos: processedVideos,
      status: 'Approved' // auto-approved so it immediately appears in mobile app
    });

    const savedReview = await newReview.save();

    const allCampaignReviews = await Review.find({
      $or: [
        { campaignId: campaign._id },
        { targetName: { $regex: new RegExp(`^${campaign.title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } }
      ],
      type: 'Campaign',
      status: 'Approved'
    });

    const count = allCampaignReviews.length;
    let avg = 0;
    if (count > 0) {
      avg = Math.round((allCampaignReviews.reduce((sum, r) => sum + r.rating, 0) / count) * 10) / 10;
    }

    campaign.rating = avg;
    campaign.reviewsCount = count;
    await campaign.save();

    const formattedSaved = formatReviewResponse(savedReview);

    res.status(201).json({
      status: true,
      message: 'Review submitted successfully for campaign',
      campaignRating: avg,
      campaignReviewsCount: count,
      video: processedVideo,
      videoUrl: processedVideo,
      videos: processedVideos,
      hasVideo: Boolean(processedVideo),
      data: formattedSaved,
      review: formattedSaved
    });
  } catch (err) {
    res.status(400).json({ status: false, message: err.message });
  }
};

router.put('/campaigns/:id', handleUpdateCampaign);
router.put('/campaigns/update/:id', handleUpdateCampaign);
router.put('/campaigns/edit/:id', handleUpdateCampaign);

router.put('/campaigns/:id/deactivate', handleDeactivateCampaign);
router.post('/campaigns/:id/deactivate', handleDeactivateCampaign);
router.patch('/campaigns/:id/deactivate', handleDeactivateCampaign);
router.put('/campaigns/deactivate/:id', handleDeactivateCampaign);
router.post('/campaigns/deactivate/:id', handleDeactivateCampaign);

router.put('/campaigns/:id/activate', handleActivateCampaign);
router.post('/campaigns/:id/activate', handleActivateCampaign);
router.patch('/campaigns/:id/activate', handleActivateCampaign);
router.put('/campaigns/activate/:id', handleActivateCampaign);
router.post('/campaigns/activate/:id', handleActivateCampaign);

router.put('/:id/deactivate', handleDeactivateCampaign);
router.post('/:id/deactivate', handleDeactivateCampaign);
router.put('/:id/activate', handleActivateCampaign);
router.post('/:id/activate', handleActivateCampaign);

router.get('/campaigns/:id/reviews', handleGetCampaignReviews);
router.get('/:id/reviews', handleGetCampaignReviews);

router.post('/campaigns/:id/reviews', handlePostCampaignReview);
router.post('/:id/reviews', handlePostCampaignReview);

router.handleMyCampaigns = handleMyCampaigns;
router.handleUpdateCampaign = handleUpdateCampaign;
router.handleDeactivateCampaign = handleDeactivateCampaign;
router.handleActivateCampaign = handleActivateCampaign;
router.handleGetCampaignReviews = handleGetCampaignReviews;
router.handlePostCampaignReview = handlePostCampaignReview;

module.exports = router;
module.exports.handleMyCampaigns = handleMyCampaigns;
module.exports.handleUpdateCampaign = handleUpdateCampaign;
module.exports.handleDeactivateCampaign = handleDeactivateCampaign;
module.exports.handleActivateCampaign = handleActivateCampaign;
module.exports.handleGetCampaignReviews = handleGetCampaignReviews;
module.exports.handlePostCampaignReview = handlePostCampaignReview;
