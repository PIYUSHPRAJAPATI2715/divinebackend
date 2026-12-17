const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const NGO = require('../models/NGO');
const Campaign = require('../models/Campaign');
const BankAccount = require('../models/BankAccount');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const { ensurePermanentDocUrl } = require('../utils/uploadHelper');
const { normalizePhone } = require('../utils/phone');
const { createAndSendNotification } = require('../utils/notification');
const {
  PLATFORM_FEE_PERCENT,
  MIN_NGO_WITHDRAWAL_AMOUNT,
  formatINR,
  maskAccountNumber,
  generateNextWithdrawalRequestId,
  findNgoForUser,
  ensureUserBankAccounts,
  formatBankAccount,
  computeCampaignWithdrawalMetrics,
  computeUserFundDashboard,
  formatWithdrawalRequest
} = require('../utils/withdrawalHelper');

const requireLoggedInUser = async (req) => {
  if (!req.user) return null;
  const userId = req.user._id || req.user.id;
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return null;
  return User.findById(userId);
};

// 1. GET /dashboard — Screen 1: NGO / Fundraiser Dashboard + Fund Summary + Recent Donations
router.get('/dashboard', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const dash = await computeUserFundDashboard(user);
    const ngo = dash.ngo;

    res.json({
      status: true,
      data: {
        organizationName: ngo?.name || user.organizationName || user.name || 'Foundation',
        logo: ngo?.logo || user.profilePhoto || null,
        verified: Boolean(ngo?.status === 'Verified' || user.verified),
        totalSuccessfulDonations: dash.totalSuccessfulDonations,
        totalSuccessfulDonationsFormatted: formatINR(dash.totalSuccessfulDonations),
        uniqueDonorsCount: dash.uniqueDonorsCount,
        totalDonationsCount: dash.totalDonationsCount,
        campaignFundsRaised: dash.campaignFundsRaised,
        campaignFundsRaisedFormatted: formatINR(dash.campaignFundsRaised),
        activeCampaignsCount: dash.activeCampaignsCount,
        availableForWithdrawal: dash.availableForWithdrawal,
        availableForWithdrawalFormatted: formatINR(dash.availableForWithdrawal),
        beneficiariesSupported: dash.beneficiariesSupported,
        fundSummary: {
          successfulDonations: dash.totalSuccessfulDonations,
          successfulDonationsFormatted: formatINR(dash.totalSuccessfulDonations),
          refundsReversals: dash.refundsReversals,
          refundsReversalsFormatted: formatINR(dash.refundsReversals),
          platformFeePercent: dash.platformFeePercent,
          platformFeeAmount: dash.platformFeeAmount,
          platformFeeFormatted: `-${formatINR(dash.platformFeeAmount)}`,
          alreadyWithdrawnOrPending: dash.alreadyWithdrawnOrPending,
          availableForWithdrawal: dash.availableForWithdrawal,
          availableForWithdrawalFormatted: formatINR(dash.availableForWithdrawal)
        },
        minWithdrawalAmount: dash.minWithdrawalAmount,
        defaultBankAccount: dash.defaultBankAccount,
        recentDonations: dash.recentDonations
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 2. GET /fund-summary — Detailed NGO Fund Summary Breakdown
router.get('/fund-summary', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const dash = await computeUserFundDashboard(user);
    res.json({
      status: true,
      data: {
        successfulDonations: dash.totalSuccessfulDonations,
        successfulDonationsFormatted: formatINR(dash.totalSuccessfulDonations),
        campaignFundsRaised: dash.campaignFundsRaised,
        danDonationsTotal: dash.danDonationsTotal,
        refundsReversals: dash.refundsReversals,
        platformFeePercent: dash.platformFeePercent,
        platformFeeAmount: dash.platformFeeAmount,
        netEligibleAmount: dash.netAfterFee,
        alreadyWithdrawnOrPending: dash.alreadyWithdrawnOrPending,
        availableForWithdrawal: dash.availableForWithdrawal,
        availableForWithdrawalFormatted: formatINR(dash.availableForWithdrawal),
        minWithdrawalAmount: dash.minWithdrawalAmount
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 3. GET /bank-accounts — Screen 8: Bank Account Management List
router.get('/bank-accounts', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const accounts = await ensureUserBankAccounts(user);
    const formatted = accounts.map(formatBankAccount);
    const defaultAccount = formatted.find(a => a.isDefault) || formatted[0] || null;

    res.json({
      status: true,
      count: formatted.length,
      defaultAccount,
      bankAccounts: formatted,
      data: formatted,
      infoNote: 'Only verified bank accounts can be used for withdrawal requests. You can add multiple bank accounts, but only one can be used at a time.'
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 4. POST /bank-accounts — Screen 8: Add New Bank Account
router.post('/bank-accounts', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const {
      bankName,
      accountNumber,
      accountHolderName,
      ifscCode,
      branchName = '',
      accountType = 'Current Account',
      cancelledChequeDoc = null,
      setAsDefault = true
    } = req.body;

    if (!bankName || !accountNumber || !accountHolderName || !ifscCode) {
      return res.status(400).json({
        status: false,
        message: 'Bank name, account holder name, account number, and IFSC code are required'
      });
    }

    const cleanAcc = String(accountNumber).replace(/\s+/g, '');
    const cleanIfsc = String(ifscCode).toUpperCase().trim();
    const ngo = await findNgoForUser(user);

    let savedCheque = null;
    if (cancelledChequeDoc && typeof cancelledChequeDoc === 'string' && cancelledChequeDoc.trim()) {
      savedCheque = await ensurePermanentDocUrl(cancelledChequeDoc.trim(), req, 'cheque');
    }

    const existingAccounts = await BankAccount.find({ userId: user._id, isActive: { $ne: false } });
    const shouldBeDefault = Boolean(setAsDefault) || existingAccounts.length === 0;

    if (shouldBeDefault && existingAccounts.length > 0) {
      await BankAccount.updateMany({ userId: user._id }, { $set: { isDefault: false } });
    }

    const account = new BankAccount({
      accountId: `BNK-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 89)}`,
      userId: user._id,
      ngoId: ngo?._id || null,
      bankName: String(bankName).trim(),
      accountNumber: cleanAcc,
      maskedAccountNumber: maskAccountNumber(cleanAcc),
      last4: cleanAcc.slice(-4),
      accountHolderName: String(accountHolderName).trim(),
      ifscCode: cleanIfsc,
      branchName: String(branchName).trim(),
      accountType: accountType || 'Current Account',
      cancelledChequeDoc: savedCheque,
      verificationStatus: 'Pending',
      isDefault: shouldBeDefault,
      isActive: true
    });

    await account.save();

    res.status(201).json({
      status: true,
      message: 'Bank account added and sent for Admin verification.',
      data: formatBankAccount(account)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 5. PUT /bank-accounts/:id — Edit bank account (resets to Pending verification)
router.put('/bank-accounts/:id', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const account = await BankAccount.findOne({ _id: req.params.id, userId: user._id, isActive: { $ne: false } });
    if (!account) return res.status(404).json({ status: false, message: 'Bank account not found' });

    const { bankName, accountNumber, accountHolderName, ifscCode, branchName, accountType, cancelledChequeDoc } = req.body;
    if (bankName !== undefined) account.bankName = String(bankName).trim();
    if (accountHolderName !== undefined) account.accountHolderName = String(accountHolderName).trim();
    if (branchName !== undefined) account.branchName = String(branchName).trim();
    if (accountType !== undefined) account.accountType = accountType;
    if (ifscCode !== undefined) account.ifscCode = String(ifscCode).toUpperCase().trim();
    if (accountNumber !== undefined) {
      const cleanAcc = String(accountNumber).replace(/\s+/g, '');
      account.accountNumber = cleanAcc;
      account.maskedAccountNumber = maskAccountNumber(cleanAcc);
      account.last4 = cleanAcc.slice(-4);
    }
    if (cancelledChequeDoc && typeof cancelledChequeDoc === 'string' && cancelledChequeDoc.trim()) {
      account.cancelledChequeDoc = await ensurePermanentDocUrl(cancelledChequeDoc.trim(), req, 'cheque');
    }

    account.verificationStatus = 'Pending';
    account.rejectionReason = '';
    await account.save();

    res.json({
      status: true,
      message: 'Bank account updated and submitted for verification.',
      data: formatBankAccount(account)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 6. PUT/POST /bank-accounts/:id/set-default — Switch active bank account
const handleSetDefaultBank = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const account = await BankAccount.findOne({ _id: req.params.id, userId: user._id, isActive: { $ne: false } });
    if (!account) return res.status(404).json({ status: false, message: 'Bank account not found' });

    await BankAccount.updateMany({ userId: user._id }, { $set: { isDefault: false } });
    account.isDefault = true;
    await account.save();

    res.json({
      status: true,
      message: `${account.bankName} (XXXX ${account.last4}) set as active bank account.`,
      data: formatBankAccount(account)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/bank-accounts/:id/set-default', handleSetDefaultBank);
router.post('/bank-accounts/:id/set-default', handleSetDefaultBank);

// 7. DELETE /bank-accounts/:id — Remove bank account
router.delete('/bank-accounts/:id', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const account = await BankAccount.findOne({ _id: req.params.id, userId: user._id, isActive: { $ne: false } });
    if (!account) return res.status(404).json({ status: false, message: 'Bank account not found' });

    account.isActive = false;
    account.isDefault = false;
    await account.save();

    // Promote another verified or available account if any
    const remaining = await BankAccount.find({ userId: user._id, isActive: { $ne: false } }).sort({ verificationStatus: -1, createdAt: -1 });
    if (remaining.length > 0 && !remaining.some(r => r.isDefault)) {
      remaining[0].isDefault = true;
      await remaining[0].save();
    }

    res.json({ status: true, message: 'Bank account removed successfully' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 8. GET /summary — Screen 2: General NGO Fund Request Withdrawal Preview
router.get('/summary', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const dash = await computeUserFundDashboard(user);
    res.json({
      status: true,
      data: {
        withdrawalType: 'NGO Fund',
        availableForWithdrawal: dash.availableForWithdrawal,
        availableForWithdrawalFormatted: formatINR(dash.availableForWithdrawal),
        minWithdrawalAmount: MIN_NGO_WITHDRAWAL_AMOUNT,
        minWithdrawalFormatted: formatINR(MIN_NGO_WITHDRAWAL_AMOUNT),
        platformFeePercent: PLATFORM_FEE_PERCENT,
        defaultBankAccount: dash.defaultBankAccount,
        bankAccounts: dash.bankAccounts,
        importantInfo: [
          'Withdrawal request will be reviewed by Admin.',
          'Amount will be transferred to your registered bank account.',
          'Processing time: 2-5 working days.'
        ]
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 9. GET /campaign/:campaignId — Image 2 Screen 2: Campaign-Specific Request Withdrawal Summary
router.get('/campaign/:campaignId', async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    let campaign = null;
    if (mongoose.Types.ObjectId.isValid(req.params.campaignId)) {
      campaign = await Campaign.findById(req.params.campaignId);
    }
    if (!campaign) {
      campaign = await Campaign.findOne({ campaignId: req.params.campaignId });
    }
    if (!campaign) {
      return res.status(404).json({ status: false, message: 'Campaign not found' });
    }

    const metrics = await computeCampaignWithdrawalMetrics(campaign);
    const accounts = await ensureUserBankAccounts(user, null, campaign);
    const formattedBanks = accounts.map(formatBankAccount);
    const defaultBank = formattedBanks.find(b => b.isDefault) || formattedBanks[0] || null;

    res.json({
      status: true,
      data: {
        withdrawalType: 'Campaign',
        campaignId: campaign._id,
        campaignCode: campaign.campaignId,
        campaignTitle: campaign.title,
        campaignDescription: campaign.description || '',
        campaignImage: (Array.isArray(campaign.images) && campaign.images[0]) || campaign.imageUrl || '',
        isVerified: Boolean(campaign.isVerified || campaign.status === 'Live' || campaign.status === 'Completed'),
        isWithdrawalEligible: metrics.isWithdrawalEligible,
        eligibilityReason: metrics.isWithdrawalEligible
          ? 'Eligible for withdrawal'
          : (metrics.remainingWithdrawable <= 0
            ? 'No withdrawable balance remaining for this campaign'
            : 'Eligible when target is reached or campaign is stopped'),
        collectedAmount: metrics.collectedAmount,
        collectedFormatted: formatINR(metrics.collectedAmount),
        platformFeePercent: metrics.platformFeePercent,
        platformFeeAmount: metrics.platformFeeAmount,
        platformFeeFormatted: formatINR(metrics.platformFeeAmount),
        netPayableAmount: metrics.netPayableAmount,
        netPayableFormatted: formatINR(metrics.netPayableAmount),
        alreadyRequestedAmount: metrics.alreadyRequestedAmount,
        remainingWithdrawable: metrics.remainingWithdrawable,
        remainingWithdrawableFormatted: formatINR(metrics.remainingWithdrawable),
        defaultBankAccount: defaultBank,
        bankAccounts: formattedBanks
      }
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// 10. POST /requests (or POST /) — Screen 2 & Image 2 Screen 2: Submit Withdrawal Request
const handleSubmitWithdrawalRequest = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const {
      campaignId = null,
      bankAccountId = null,
      amount,
      requestedAmount,
      note = ''
    } = req.body;

    let resolvedCampaign = null;
    if (campaignId) {
      if (mongoose.Types.ObjectId.isValid(campaignId)) {
        resolvedCampaign = await Campaign.findById(campaignId);
      }
      if (!resolvedCampaign) {
        resolvedCampaign = await Campaign.findOne({ campaignId });
      }
    }

    const ngo = await findNgoForUser(user);
    const accounts = await ensureUserBankAccounts(user, ngo, resolvedCampaign);

    // Resolve bank account (selected or active default)
    let selectedBank = null;
    if (bankAccountId && mongoose.Types.ObjectId.isValid(bankAccountId)) {
      selectedBank = accounts.find(a => String(a._id) === String(bankAccountId));
    }
    if (!selectedBank) {
      selectedBank = accounts.find(a => a.isDefault) || accounts[0] || null;
    }

    if (!selectedBank) {
      return res.status(400).json({
        status: false,
        code: 'NO_BANK_ACCOUNT',
        message: 'No registered bank account found. Please add a bank account first.'
      });
    }

    if (selectedBank.verificationStatus !== 'Verified') {
      return res.status(400).json({
        status: false,
        code: 'BANK_NOT_VERIFIED',
        message: 'Only verified bank accounts can be used for withdrawal requests. Selected bank account is ' + selectedBank.verificationStatus + '.'
      });
    }

    const cleanNote = String(note || '').trim();
    if (cleanNote.length > 500) {
      return res.status(400).json({ status: false, message: 'Note cannot exceed 500 characters' });
    }

    const formattedBank = formatBankAccount(selectedBank);
    let withdrawalType = 'NGO Fund';
    let collectedAmount = 0;
    let platformFeeAmount = 0;
    let netPayableAmount = 0;
    let finalAmount = Number(requestedAmount !== undefined ? requestedAmount : amount);

    if (campaignId) {
      withdrawalType = 'Campaign';
      if (!resolvedCampaign) {
        return res.status(404).json({ status: false, message: 'Campaign not found' });
      }

      // Check ownership (handles phone formatting differences via normalizePhone)
      const uPhone = normalizePhone(user.phone);
      const cPhone = normalizePhone(resolvedCampaign.userPhone);
      const ownsCampaign = String(resolvedCampaign.userId) === String(user._id)
        || (ngo && String(resolvedCampaign.ngoId) === String(ngo._id))
        || (uPhone && cPhone && uPhone === cPhone);

      if (!ownsCampaign) {
        return res.status(403).json({ status: false, message: 'You do not have permission to withdraw from this campaign' });
      }

      const metrics = await computeCampaignWithdrawalMetrics(resolvedCampaign);
      if (!metrics.isCompleted && !metrics.isStopped && !metrics.isTargetReached) {
        return res.status(400).json({
          status: false,
          code: 'CAMPAIGN_NOT_ELIGIBLE',
          message: 'Campaign is eligible for withdrawal only when the target is reached or the campaign is stopped/completed.'
        });
      }

      if (metrics.remainingWithdrawable <= 0) {
        return res.status(400).json({
          status: false,
          code: 'INSUFFICIENT_CAMPAIGN_FUNDS',
          message: 'No withdrawable balance remaining for this campaign.'
        });
      }

      if (!finalAmount || isNaN(finalAmount)) {
        finalAmount = metrics.remainingWithdrawable;
      }

      if (finalAmount <= 0 || finalAmount > metrics.remainingWithdrawable) {
        return res.status(400).json({
          status: false,
          message: `Requested amount must be between ₹1 and ${formatINR(metrics.remainingWithdrawable)}.`
        });
      }

      collectedAmount = metrics.collectedAmount;
      platformFeeAmount = metrics.platformFeeAmount;
      netPayableAmount = metrics.netPayableAmount;
    } else {
      // NGO / General Fund withdrawal
      const dash = await computeUserFundDashboard(user);

      if (!finalAmount || isNaN(finalAmount) || finalAmount <= 0) {
        return res.status(400).json({ status: false, message: 'Please enter a valid withdrawal amount' });
      }
      if (finalAmount < MIN_NGO_WITHDRAWAL_AMOUNT) {
        return res.status(400).json({
          status: false,
          message: `Minimum withdrawal amount is ${formatINR(MIN_NGO_WITHDRAWAL_AMOUNT)}.`
        });
      }
      if (finalAmount > dash.availableForWithdrawal) {
        return res.status(400).json({
          status: false,
          code: 'INSUFFICIENT_FUNDS',
          message: `Requested amount exceeds available withdrawal balance (${formatINR(dash.availableForWithdrawal)}).`
        });
      }

      collectedAmount = dash.totalSuccessfulDonations;
      platformFeeAmount = dash.platformFeeAmount;
      netPayableAmount = dash.netAfterFee;
    }

    const requestId = await generateNextWithdrawalRequestId();
    const isCampaignCompletedOrStopped = resolvedCampaign
      ? Boolean(resolvedCampaign.status === 'Completed' || resolvedCampaign.isDeactivated || resolvedCampaign.deactivationMarkedAsRead || collectedAmount >= (resolvedCampaign ? Number(String(resolvedCampaign.goal || '0').replace(/[^0-9.]/g, '')) : 0))
      : true;
    const isProfileDocsVerified = Boolean(ngo?.status === 'Verified' || user.verified);

    const newReq = new WithdrawalRequest({
      requestId,
      withdrawalType,
      userId: user._id,
      userRole: user.role || 'ngo',
      ownerName: ngo?.name || user.organizationName || user.name || 'Owner',
      ownerEmail: ngo?.email || user.email || '',
      ownerPhone: ngo?.phone || user.phone || '',
      ngoId: ngo?._id || null,
      campaignId: resolvedCampaign?._id || null,
      campaignTitle: resolvedCampaign?.title || '',
      campaignImage: resolvedCampaign
        ? ((Array.isArray(resolvedCampaign.images) && resolvedCampaign.images[0]) || resolvedCampaign.imageUrl || '')
        : '',
      campaignGoal: resolvedCampaign ? Number(String(resolvedCampaign.goal || '0').replace(/[^0-9.]/g, '')) || 0 : 0,
      campaignRaised: resolvedCampaign ? collectedAmount : 0,
      campaignDonorsCount: resolvedCampaign ? Number(resolvedCampaign.donorsCount || 0) : 0,
      collectedAmount,
      platformFeePercent: PLATFORM_FEE_PERCENT,
      platformFeeAmount,
      netPayableAmount,
      requestedAmount: finalAmount,
      note: cleanNote,
      bankAccountId: selectedBank._id,
      bankSnapshot: {
        bankName: selectedBank.bankName,
        accountHolderName: selectedBank.accountHolderName,
        accountNumber: selectedBank.accountNumber,
        maskedAccountNumber: formattedBank.maskedAccountNumber,
        last4: formattedBank.last4,
        ifscCode: selectedBank.ifscCode,
        accountType: selectedBank.accountType,
        verificationStatus: selectedBank.verificationStatus
      },
      status: 'Pending Review',
      adminChecklist: {
        campaignCompletedOrStopped: isCampaignCompletedOrStopped,
        documentsVerified: isProfileDocsVerified,
        bankAccountVerified: selectedBank.verificationStatus === 'Verified',
        noPendingDisputes: false
      },
      submittedAt: new Date()
    });

    await newReq.save();

    // Update campaign legacy withdrawal flags if campaign-level
    if (resolvedCampaign) {
      resolvedCampaign.withdrawalRequested = true;
      resolvedCampaign.withdrawalStatus = 'Requested';
      resolvedCampaign.withdrawalRequests.push({
        amount: finalAmount,
        requestedAt: new Date(),
        status: 'Pending'
      });
      await resolvedCampaign.save();
    }

    try {
      await createAndSendNotification({
        userId: user._id,
        title: 'Withdrawal Request Submitted 💸',
        body: `Your withdrawal request ${requestId} for ${formatINR(finalAmount)} to ${formattedBank.displayLabel} has been sent to Admin for review.`,
        type: 'withdrawal',
        screen: 'withdrawal_requests',
        dataId: String(newReq._id)
      });
    } catch (notifErr) {
      console.error('Withdrawal submit notification error:', notifErr.message);
    }

    res.status(201).json({
      status: true,
      message: 'Withdrawal Request Submitted! Your request has been sent to Admin for review. You will be notified once it is approved.',
      data: formatWithdrawalRequest(newReq)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/requests', handleSubmitWithdrawalRequest);
router.post('/', handleSubmitWithdrawalRequest);

// 11. GET /requests (or GET /) — Screen 4: Withdrawal Requests List with Tab Counts
const handleListMyWithdrawals = async (req, res) => {
  try {
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    const allReqs = await WithdrawalRequest.find({ userId: user._id }).sort({ createdAt: -1 });
    const formatted = allReqs.map(formatWithdrawalRequest);

    const counts = {
      all: formatted.length,
      pending: formatted.filter(r => r.status === 'Pending Review').length,
      approved: formatted.filter(r => ['Approved', 'Transfer Initiated', 'Completed'].includes(r.status)).length,
      rejected: formatted.filter(r => r.status === 'Rejected').length
    };

    const filterStatus = String(req.query.status || 'all').toLowerCase().trim();
    let filtered = formatted;
    if (filterStatus === 'pending' || filterStatus === 'pending review') {
      filtered = formatted.filter(r => r.status === 'Pending Review');
    } else if (filterStatus === 'approved') {
      filtered = formatted.filter(r => ['Approved', 'Transfer Initiated', 'Completed'].includes(r.status));
    } else if (filterStatus === 'completed') {
      filtered = formatted.filter(r => r.status === 'Completed');
    } else if (filterStatus === 'rejected') {
      filtered = formatted.filter(r => r.status === 'Rejected');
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

router.get('/requests', handleListMyWithdrawals);
router.get('/', handleListMyWithdrawals);

// 12. GET /requests/:id (or GET /:id) — Screens 5, 6, 7: Withdrawal Details
const handleGetWithdrawalDetails = async (req, res, next) => {
  try {
    const idParam = req.params.id;
    if (['dashboard', 'fund-summary', 'bank-accounts', 'summary', 'campaign', 'requests'].includes(idParam)) {
      return next();
    }
    const user = await requireLoggedInUser(req);
    if (!user) return res.status(401).json({ status: false, message: 'Authentication required' });

    let doc = null;
    if (mongoose.Types.ObjectId.isValid(idParam)) {
      doc = await WithdrawalRequest.findOne({ _id: idParam, userId: user._id });
    }
    if (!doc) {
      doc = await WithdrawalRequest.findOne({ requestId: idParam, userId: user._id });
    }
    if (!doc) {
      return res.status(404).json({ status: false, message: 'Withdrawal request not found' });
    }

    res.json({
      status: true,
      data: formatWithdrawalRequest(doc)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/requests/:id', handleGetWithdrawalDetails);
router.get('/:id', handleGetWithdrawalDetails);

module.exports = router;
