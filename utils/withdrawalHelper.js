const BankAccount = require('../models/BankAccount');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const Campaign = require('../models/Campaign');
const NGO = require('../models/NGO');
const Transaction = require('../models/Transaction');
const DanDonation = require('../models/DanDonation');
const { buildPhoneFilter, getPhoneVariants } = require('./phone');
const { calculateDaysLeft, isCampaignExpired } = require('./campaignHelper');

const PLATFORM_FEE_PERCENT = 5;
const MIN_NGO_WITHDRAWAL_AMOUNT = 1000;

function parseINR(val) {
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  const cleaned = String(val || '0').replace(/[^0-9.]/g, '');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

function formatINR(num) {
  const n = Math.round(Number(num) || 0);
  return `₹${n.toLocaleString('en-IN')}`;
}

function maskAccountNumber(accNum) {
  const clean = String(accNum || '').replace(/\s+/g, '');
  if (!clean) return 'XXXX XXXX';
  const last4 = clean.slice(-4);
  return `XXXX XXXX ${last4}`;
}

function formatDateTimeDisplay(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = String(d.getDate()).padStart(2, '0');
  const mon = months[d.getMonth()];
  const yr = d.getFullYear();
  let hrs = d.getHours();
  const mins = String(d.getMinutes()).padStart(2, '0');
  const ampm = hrs >= 12 ? 'PM' : 'AM';
  hrs = hrs % 12 || 12;
  return `${day} ${mon} ${yr}, ${String(hrs).padStart(2, '0')}:${mins} ${ampm}`;
}

function formatDateOnly(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d.getDate()).padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

async function generateNextWithdrawalRequestId() {
  const latest = await WithdrawalRequest.findOne({ requestId: /^WD-\d+$/ })
    .sort({ createdAt: -1 })
    .select('requestId')
    .lean();
  let nextNum = 1001;
  if (latest && latest.requestId) {
    const parsed = parseInt(latest.requestId.replace('WD-', ''), 10);
    if (!isNaN(parsed)) nextNum = parsed + 1;
  }
  while (await WithdrawalRequest.exists({ requestId: `WD-${nextNum}` })) {
    nextNum += 1;
  }
  return `WD-${nextNum}`;
}

async function findNgoForUser(user) {
  if (!user) return null;
  const orConds = [];
  if (user.email) orConds.push({ email: user.email });
  if (user.phone) orConds.push(buildPhoneFilter(user.phone));
  if (orConds.length === 0) return null;
  return NGO.findOne({ $or: orConds });
}

// Auto-seed user's registered bank accounts from NGO/User profile AND Individual Campaigns (campaign.bankDetails)
async function ensureUserBankAccounts(user, ngo = null, extraCampaign = null) {
  if (!user) return [];
  let accounts = await BankAccount.find({ userId: user._id, isActive: { $ne: false } })
    .sort({ isDefault: -1, createdAt: -1 });

  const existingAccNums = new Set(
    accounts.map(a => String(a.accountNumber || '').replace(/\s+/g, '').toLowerCase()).filter(Boolean)
  );

  const resolvedNgo = ngo || (await findNgoForUser(user));
  const candidates = [];

  // 1. From NGO or User profile bank fields
  const profileAccNum = resolvedNgo?.bankAccountNumber || user.bankAccountNumber || '';
  const profileBankName = resolvedNgo?.bankName || user.bankName || '';
  const profileHolder = resolvedNgo?.bankAccountHolder || user.bankAccountHolder || resolvedNgo?.name || user.name || '';
  const profileIfsc = resolvedNgo?.bankIFSC || user.bankIFSC || '';
  const profileBranch = resolvedNgo?.bankBranch || user.bankBranch || '';

  if (profileAccNum && profileBankName) {
    const isProfileVerified = Boolean(
      resolvedNgo?.status === 'Verified' || user.verified === true || user.verificationStatus === 'Verified'
    );
    candidates.push({
      ngoId: resolvedNgo?._id || null,
      bankName: profileBankName,
      accountNumber: profileAccNum,
      accountHolderName: profileHolder || 'Account Holder',
      ifscCode: profileIfsc || 'PENDING',
      branchName: profileBranch,
      accountType: user.role === 'donor' ? 'Savings Account' : 'Current Account',
      cancelledChequeDoc: resolvedNgo?.cancelledChequeDoc || user.cancelledChequeDoc || null,
      verificationStatus: isProfileVerified ? 'Verified' : 'Pending'
    });
  }

  // 2. From Campaigns created by this user (especially Individual users who add bank details during campaign creation)
  const campConds = [{ userId: user._id }];
  if (user.phone && String(user.phone).trim()) {
    const phoneVariants = getPhoneVariants(user.phone);
    if (phoneVariants.length > 0) {
      campConds.push({ userPhone: { $in: phoneVariants } });
      campConds.push({ mobile: { $in: phoneVariants } });
    }
  }
  if (user.email && String(user.email).trim()) {
    campConds.push({ email: String(user.email).trim() });
  }
  const userCampaigns = await Campaign.find({
    $or: campConds,
    'bankDetails.accountNumber': { $exists: true, $nin: [null, ''] }
  }).sort({ createdAt: -1 }).lean();

  if (extraCampaign && extraCampaign.bankDetails && extraCampaign.bankDetails.accountNumber) {
    const alreadyInList = userCampaigns.some(c => String(c._id) === String(extraCampaign._id));
    if (!alreadyInList) {
      userCampaigns.unshift(extraCampaign.toObject ? extraCampaign.toObject() : extraCampaign);
    }
  }

  for (const c of userCampaigns) {
    const bd = c.bankDetails || {};
    const cAcc = String(bd.accountNumber || bd.bankAccountNumber || '').replace(/\s+/g, '').trim();
    const cBank = String(bd.bankName || '').trim();
    const cHolder = String(bd.holderName || bd.accountHolderName || bd.bankAccountHolder || c.user || user.name || '').trim();
    const cIfsc = String(bd.ifscCode || bd.ifsc || bd.bankIFSC || '').toUpperCase().trim();
    const cBranch = String(bd.branchName || bd.branch || '').trim();

    if (cAcc && cBank) {
      const isCampVerified = Boolean(
        c.isVerified === true || c.verificationStatus === 'Approved' || c.status === 'Live' || c.status === 'Completed'
      );
      candidates.push({
        ngoId: c.ngoId || resolvedNgo?._id || null,
        bankName: cBank,
        accountNumber: cAcc,
        accountHolderName: cHolder || 'Account Holder',
        ifscCode: cIfsc || 'PENDING',
        branchName: cBranch,
        accountType: user.role === 'donor' ? 'Savings Account' : 'Current Account',
        cancelledChequeDoc: null,
        verificationStatus: isCampVerified ? 'Verified' : 'Pending'
      });
    }
  }

  for (const cand of candidates) {
    const cleanAcc = String(cand.accountNumber || '').replace(/\s+/g, '');
    const key = cleanAcc.toLowerCase();
    if (!cleanAcc || existingAccNums.has(key)) continue;

    existingAccNums.add(key);
    const created = new BankAccount({
      accountId: `BNK-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 89)}`,
      userId: user._id,
      ngoId: cand.ngoId || null,
      bankName: cand.bankName,
      accountNumber: cleanAcc,
      maskedAccountNumber: maskAccountNumber(cleanAcc),
      last4: cleanAcc.slice(-4),
      accountHolderName: cand.accountHolderName,
      ifscCode: String(cand.ifscCode).toUpperCase(),
      branchName: cand.branchName || '',
      accountType: cand.accountType || 'Savings Account',
      cancelledChequeDoc: cand.cancelledChequeDoc || null,
      verificationStatus: cand.verificationStatus,
      isDefault: accounts.length === 0,
      isActive: true
    });
    await created.save();
    accounts.push(created);
  }

  return accounts;
}

// Backfill campaign-registered bank accounts across all users (used by Admin Bank Verification list)
async function backfillAllCampaignBankAccounts() {
  try {
    const User = require('../models/User');
    const campaignsWithBank = await Campaign.find({
      userId: { $ne: null },
      'bankDetails.accountNumber': { $exists: true, $nin: [null, ''] }
    }).select('userId bankDetails isVerified verificationStatus status ngoId user').lean();

    const uniqueUserIds = Array.from(new Set(campaignsWithBank.map(c => String(c.userId))));
    for (const uid of uniqueUserIds) {
      const u = await User.findById(uid).lean();
      if (u) {
        await ensureUserBankAccounts(u);
      }
    }
  } catch (err) {
    console.error('backfillAllCampaignBankAccounts warning:', err.message);
  }
}

function formatBankAccount(acc) {
  const obj = acc.toObject ? acc.toObject() : { ...acc };
  const masked = obj.maskedAccountNumber || maskAccountNumber(obj.accountNumber);
  const last4 = obj.last4 || String(obj.accountNumber || '').slice(-4);
  return {
    ...obj,
    maskedAccountNumber: masked,
    last4,
    displayLabel: `${obj.bankName} (XXXX ${last4})`,
    isVerified: obj.verificationStatus === 'Verified'
  };
}

// Compute Campaign-specific financial & eligibility breakdown (Image 2)
async function computeCampaignWithdrawalMetrics(campaign) {
  const now = new Date();
  const cObj = campaign.toObject ? campaign.toObject() : { ...campaign };
  const collectedAmount = parseINR(cObj.raised);
  const goalAmount = parseINR(cObj.goal);
  const platformFeeAmount = Math.round((collectedAmount * PLATFORM_FEE_PERCENT) / 100);
  const netPayableAmount = Math.max(0, collectedAmount - platformFeeAmount);

  const existingReqs = await WithdrawalRequest.find({
    campaignId: cObj._id,
    status: { $ne: 'Rejected' }
  }).lean();

  const alreadyRequestedAmount = existingReqs.reduce((s, r) => s + (Number(r.requestedAmount) || 0), 0);
  const remainingWithdrawable = Math.max(0, netPayableAmount - alreadyRequestedAmount);

  const isExpired = isCampaignExpired(cObj, now);
  const isCompleted = Boolean(cObj.status === 'Completed' || isExpired || cObj.deactivationMarkedAsRead === true);
  const isStopped = Boolean(cObj.isDeactivated === true || cObj.status === 'Deactivated' || cObj.status === 'Inactive');
  const isTargetReached = goalAmount > 0 && collectedAmount >= goalAmount;

  const isEligibleCondition = isCompleted || isStopped || isTargetReached;
  const isWithdrawalEligible = isEligibleCondition && remainingWithdrawable > 0;

  return {
    collectedAmount,
    goalAmount,
    platformFeePercent: PLATFORM_FEE_PERCENT,
    platformFeeAmount,
    netPayableAmount,
    alreadyRequestedAmount,
    remainingWithdrawable,
    isCompleted,
    isStopped,
    isTargetReached,
    isWithdrawalEligible,
    daysLeft: calculateDaysLeft(cObj, now),
    donorsCount: Number(cObj.donorsCount || 0)
  };
}

// Compute NGO / User Overall Dashboard & Fund Summary (Image 1 Screen 1)
async function computeUserFundDashboard(user) {
  const ngo = await findNgoForUser(user);
  const now = new Date();

  const campQuery = [{ userId: user._id }];
  if (ngo) campQuery.push({ ngoId: ngo._id });
  if (user.phone) campQuery.push({ userPhone: user.phone });

  const myCampaigns = await Campaign.find({ $or: campQuery }).sort({ createdAt: -1 });

  let campaignFundsRaised = 0;
  let activeCampaignsCount = 0;
  let totalDonorsFromCampaigns = 0;

  const campaignIds = myCampaigns.map(c => c._id);

  for (const c of myCampaigns) {
    campaignFundsRaised += parseINR(c.raised);
    totalDonorsFromCampaigns += Number(c.donorsCount || 0);
    const expired = isCampaignExpired(c, now);
    if (c.status === 'Live' && c.isActive !== false && !c.isDeactivated && !expired) {
      activeCampaignsCount += 1;
    }
  }

  // Also check DanDonation / Transaction donations for this NGO/campaigns
  const danQuery = ngo ? [{ ngoId: ngo._id }] : [];
  let danTotal = 0;
  let danDonationsList = [];
  if (danQuery.length > 0) {
    danDonationsList = await DanDonation.find({ $or: danQuery, paymentStatus: 'Success' })
      .sort({ createdAt: -1 })
      .lean();
    danTotal = danDonationsList.reduce((s, d) => s + (Number(d.totalAmount) || 0), 0);
  }

  const txConditions = [];
  if (campaignIds.length > 0) txConditions.push({ campaignId: { $in: campaignIds } });
  if (ngo) txConditions.push({ ngoId: ngo._id });

  let recentDonationTxs = [];
  let refundsReversals = 0;
  const uniqueDonorSet = new Set();

  if (txConditions.length > 0) {
    const allRelatedTx = await Transaction.find({ $or: txConditions, type: 'Donation' })
      .sort({ createdAt: -1 })
      .lean();
    recentDonationTxs = allRelatedTx.filter(t => t.status === 'Success');
    refundsReversals = allRelatedTx
      .filter(t => t.status === 'Failed')
      .reduce((s, t) => s + (Number(t.amount) || 0), 0);
    recentDonationTxs.forEach(t => {
      const k = t.userId ? String(t.userId) : (t.mobile || t.email || t.user);
      if (k) uniqueDonorSet.add(k);
    });
  }

  danDonationsList.forEach(d => {
    const k = d.donorId ? String(d.donorId) : (d.donorPhone || d.donorEmail || d.donorName);
    if (k) uniqueDonorSet.add(k);
  });

  const totalSuccessfulDonations = campaignFundsRaised + danTotal;
  const platformFeeAmount = Math.round((totalSuccessfulDonations * PLATFORM_FEE_PERCENT) / 100);
  const netAfterFee = Math.max(0, totalSuccessfulDonations - refundsReversals - platformFeeAmount);

  const nonRejectedWithdrawals = await WithdrawalRequest.find({
    userId: user._id,
    status: { $ne: 'Rejected' }
  }).lean();

  const alreadyWithdrawnOrPending = nonRejectedWithdrawals.reduce(
    (s, w) => s + (Number(w.requestedAmount) || 0),
    0
  );

  const availableForWithdrawal = Math.max(0, netAfterFee - alreadyWithdrawnOrPending);

  const recentDonations = [
    ...recentDonationTxs.slice(0, 15).map(t => ({
      id: t.transactionId || String(t._id),
      donationId: t.transactionId || `DON-${String(t._id).slice(-6).toUpperCase()}`,
      donorName: t.user || 'Donor',
      amount: Number(t.amount) || 0,
      amountFormatted: `+${formatINR(t.amount)}`,
      date: formatDateOnly(t.date || t.createdAt),
      rawDate: t.date || t.createdAt,
      status: t.status || 'Success'
    })),
    ...danDonationsList.slice(0, 15).map(d => ({
      id: d.donationId || String(d._id),
      donationId: d.donationId || `DON-${String(d._id).slice(-6).toUpperCase()}`,
      donorName: d.donorName || 'Donor',
      amount: Number(d.totalAmount) || 0,
      amountFormatted: `+${formatINR(d.totalAmount)}`,
      date: formatDateOnly(d.createdAt),
      rawDate: d.createdAt,
      status: 'Success'
    }))
  ]
    .sort((a, b) => new Date(b.rawDate) - new Date(a.rawDate))
    .slice(0, 10);

  const bankAccounts = await ensureUserBankAccounts(user, ngo);
  const formattedBanks = bankAccounts.map(formatBankAccount);
  const defaultBank = formattedBanks.find(b => b.isDefault) || formattedBanks[0] || null;

  const uniqueDonorsCount = Math.max(uniqueDonorSet.size, totalDonorsFromCampaigns);
  const totalDonationsCount = Math.max(
    recentDonationTxs.length + danDonationsList.length,
    totalDonorsFromCampaigns
  );

  return {
    ngo,
    myCampaigns,
    totalSuccessfulDonations,
    campaignFundsRaised,
    danDonationsTotal: danTotal,
    uniqueDonorsCount,
    totalDonationsCount,
    activeCampaignsCount,
    beneficiariesSupported: totalDonorsFromCampaigns || uniqueDonorsCount,
    refundsReversals,
    platformFeePercent: PLATFORM_FEE_PERCENT,
    platformFeeAmount,
    netAfterFee,
    alreadyWithdrawnOrPending,
    availableForWithdrawal,
    minWithdrawalAmount: MIN_NGO_WITHDRAWAL_AMOUNT,
    recentDonations,
    bankAccounts: formattedBanks,
    defaultBankAccount: defaultBank
  };
}

function buildWithdrawalTimeline(w) {
  const isRejected = w.status === 'Rejected';
  const isApprovedOrBeyond = ['Approved', 'Transfer Initiated', 'Completed'].includes(w.status);
  const isTransferInitiatedOrDone = ['Transfer Initiated', 'Completed'].includes(w.status);
  const isCompleted = w.status === 'Completed';

  return [
    {
      step: 1,
      key: 'submitted',
      label: 'Request Submitted',
      status: 'completed',
      timestamp: formatDateTimeDisplay(w.submittedAt || w.createdAt)
    },
    {
      step: 2,
      key: 'admin_review',
      label: 'Admin Review',
      status: isRejected ? 'rejected' : (isApprovedOrBeyond ? 'completed' : 'in_progress'),
      subLabel: isRejected ? 'Rejected' : (isApprovedOrBeyond ? 'Approved' : 'In Progress'),
      timestamp: formatDateTimeDisplay(isRejected ? w.rejectedAt : w.approvedAt)
    },
    {
      step: 3,
      key: 'transfer_initiated',
      label: 'Transfer Initiated',
      status: isRejected ? 'pending' : (isCompleted ? 'completed' : (isTransferInitiatedOrDone ? 'completed' : 'pending')),
      timestamp: formatDateTimeDisplay(w.transferInitiatedAt)
    },
    {
      step: 4,
      key: 'completed',
      label: 'Completed',
      status: isCompleted ? 'completed' : 'pending',
      timestamp: formatDateTimeDisplay(w.completedAt)
    }
  ];
}

function formatWithdrawalRequest(reqDoc) {
  const w = reqDoc.toObject ? reqDoc.toObject() : { ...reqDoc };
  const bankSnap = w.bankSnapshot || {};
  const bankLabel = bankSnap.bankName
    ? `${bankSnap.bankName} (XXXX ${bankSnap.last4 || String(bankSnap.accountNumber || '').slice(-4)})`
    : 'N/A';

  return {
    ...w,
    amount: w.requestedAmount,
    amountFormatted: formatINR(w.requestedAmount),
    collectedFormatted: formatINR(w.collectedAmount),
    platformFeeFormatted: formatINR(w.platformFeeAmount),
    netPayableFormatted: formatINR(w.netPayableAmount),
    bankDisplayLabel: bankLabel,
    requestedOnFormatted: formatDateTimeDisplay(w.submittedAt || w.createdAt),
    submittedDateOnly: formatDateOnly(w.submittedAt || w.createdAt),
    approvedOnFormatted: formatDateTimeDisplay(w.approvedAt),
    rejectedOnFormatted: formatDateTimeDisplay(w.rejectedAt),
    transferInitiatedOnFormatted: formatDateTimeDisplay(w.transferInitiatedAt),
    completedOnFormatted: formatDateTimeDisplay(w.completedAt),
    timelineSteps: buildWithdrawalTimeline(w)
  };
}

module.exports = {
  PLATFORM_FEE_PERCENT,
  MIN_NGO_WITHDRAWAL_AMOUNT,
  parseINR,
  formatINR,
  maskAccountNumber,
  formatDateTimeDisplay,
  formatDateOnly,
  generateNextWithdrawalRequestId,
  findNgoForUser,
  ensureUserBankAccounts,
  backfillAllCampaignBankAccounts,
  formatBankAccount,
  computeCampaignWithdrawalMetrics,
  computeUserFundDashboard,
  formatWithdrawalRequest
};
