const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const WithdrawalRequest = require('../../models/WithdrawalRequest');
const BankAccount = require('../../models/BankAccount');
const Campaign = require('../../models/Campaign');
const NGO = require('../../models/NGO');
const User = require('../../models/User');
const Transaction = require('../../models/Transaction');
const { createAndSendNotification } = require('../../utils/notification');
const {
  formatINR,
  formatBankAccount,
  formatWithdrawalRequest,
  parseINR,
  backfillAllCampaignBankAccounts
} = require('../../utils/withdrawalHelper');
const { calculateDaysLeft } = require('../../utils/campaignHelper');

// =======================================================
// 1. ADMIN BANK ACCOUNT VERIFICATION QUEUE
// =======================================================

router.get('/bank-accounts', async (req, res) => {
  try {
    await backfillAllCampaignBankAccounts();
    const { status = 'all', search = '' } = req.query;
    const accounts = await BankAccount.find({ isActive: { $ne: false } })
      .populate('userId', 'name organizationName email phone role')
      .sort({ createdAt: -1 });

    const counts = {
      all: accounts.length,
      pending: accounts.filter(a => a.verificationStatus === 'Pending').length,
      verified: accounts.filter(a => a.verificationStatus === 'Verified').length,
      rejected: accounts.filter(a => a.verificationStatus === 'Rejected').length
    };

    let formatted = accounts.map(a => {
      const f = formatBankAccount(a);
      const u = a.userId || {};
      return {
        ...f,
        ownerName: u.organizationName || u.name || f.accountHolderName || 'User',
        ownerEmail: u.email || '',
        ownerPhone: u.phone || '',
        userRole: u.role || 'ngo'
      };
    });

    const st = String(status).toLowerCase();
    if (st !== 'all') {
      formatted = formatted.filter(a => a.verificationStatus.toLowerCase() === st);
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      formatted = formatted.filter(a =>
        (a.bankName || '').toLowerCase().includes(q) ||
        (a.accountHolderName || '').toLowerCase().includes(q) ||
        (a.ownerName || '').toLowerCase().includes(q) ||
        (a.ifscCode || '').toLowerCase().includes(q) ||
        (a.last4 || '').includes(q)
      );
    }

    res.json({
      status: true,
      counts,
      count: formatted.length,
      bankAccounts: formatted,
      data: formatted
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

const handleVerifyBankAccount = async (req, res) => {
  try {
    const account = await BankAccount.findById(req.params.id);
    if (!account) return res.status(404).json({ status: false, message: 'Bank account not found' });

    account.verificationStatus = 'Verified';
    account.rejectionReason = '';
    await account.save();

    try {
      await createAndSendNotification({
        userId: account.userId,
        title: 'Bank Account Verified ✅',
        body: `Your ${account.bankName} (XXXX ${account.last4}) bank account has been verified for withdrawals.`,
        type: 'bank_account',
        screen: 'bank_accounts',
        dataId: String(account._id)
      });
    } catch (e) {}

    res.json({
      status: true,
      message: 'Bank account verified successfully',
      data: formatBankAccount(account)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/bank-accounts/:id/verify', handleVerifyBankAccount);
router.post('/bank-accounts/:id/verify', handleVerifyBankAccount);

const handleRejectBankAccount = async (req, res) => {
  try {
    const reason = String(req.body.rejectionReason || req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ status: false, message: 'Rejection reason is required' });

    const account = await BankAccount.findById(req.params.id);
    if (!account) return res.status(404).json({ status: false, message: 'Bank account not found' });

    account.verificationStatus = 'Rejected';
    account.rejectionReason = reason;
    await account.save();

    try {
      await createAndSendNotification({
        userId: account.userId,
        title: 'Bank Account Verification Failed ⚠️',
        body: `Your ${account.bankName} (XXXX ${account.last4}) bank account was rejected. Reason: ${reason}`,
        type: 'bank_account',
        screen: 'bank_accounts',
        dataId: String(account._id)
      });
    } catch (e) {}

    res.json({
      status: true,
      message: 'Bank account rejected',
      data: formatBankAccount(account)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/bank-accounts/:id/reject', handleRejectBankAccount);
router.post('/bank-accounts/:id/reject', handleRejectBankAccount);

// =======================================================
// 2. ADMIN WITHDRAWAL REQUESTS QUEUE & ACTIONS
// =======================================================

const handleListAdminWithdrawals = async (req, res) => {
  try {
    const { status = 'all', dateFilter = 'all', search = '' } = req.query;

    const allReqs = await WithdrawalRequest.find()
      .populate('campaignId', 'title description imageUrl images goal raised donorsCount endDate status isVerified isDeactivated')
      .sort({ createdAt: -1 });

    const enriched = allReqs.map(w => {
      const formatted = formatWithdrawalRequest(w);
      const c = w.campaignId;
      let campaignInfo = null;
      if (c && typeof c === 'object') {
        const goalNum = parseINR(c.goal);
        const raisedNum = parseINR(c.raised);
        const pct = goalNum > 0 ? Math.min(100, Math.round((raisedNum / goalNum) * 100)) : 0;
        campaignInfo = {
          _id: c._id,
          title: c.title,
          description: c.description || '',
          imageUrl: (Array.isArray(c.images) && c.images[0]) || c.imageUrl || formatted.campaignImage || '',
          goalAmount: goalNum,
          goalFormatted: formatINR(goalNum),
          raisedAmount: raisedNum,
          raisedFormatted: formatINR(raisedNum),
          progressPercent: pct,
          donorsCount: Number(c.donorsCount || formatted.campaignDonorsCount || 0),
          daysLeft: calculateDaysLeft(c),
          isVerified: Boolean(c.isVerified || c.status === 'Live' || c.status === 'Completed'),
          status: c.status
        };
      }
      return {
        ...formatted,
        campaignLabel: c?.title || formatted.campaignTitle || 'NGO General Fund',
        campaignInfo
      };
    });

    const counts = {
      all: enriched.length,
      pending: enriched.filter(r => r.status === 'Pending Review').length,
      approved: enriched.filter(r => ['Approved', 'Transfer Initiated'].includes(r.status)).length,
      completed: enriched.filter(r => r.status === 'Completed').length,
      rejected: enriched.filter(r => r.status === 'Rejected').length
    };

    const kpis = {
      totalRequests: enriched.length,
      pendingCount: counts.pending,
      pendingAmount: enriched
        .filter(r => r.status === 'Pending Review')
        .reduce((s, r) => s + (Number(r.requestedAmount) || 0), 0),
      approvedCount: counts.approved + counts.completed,
      disbursedAmount: enriched
        .filter(r => ['Approved', 'Transfer Initiated', 'Completed'].includes(r.status))
        .reduce((s, r) => s + (Number(r.requestedAmount) || 0), 0)
    };

    let filtered = enriched;
    const st = String(status).toLowerCase().trim();
    if (st && st !== 'all') {
      if (st === 'pending' || st === 'pending review') {
        filtered = filtered.filter(r => r.status === 'Pending Review');
      } else if (st === 'approved') {
        filtered = filtered.filter(r => ['Approved', 'Transfer Initiated', 'Completed'].includes(r.status));
      } else if (st === 'completed') {
        filtered = filtered.filter(r => r.status === 'Completed');
      } else if (st === 'rejected') {
        filtered = filtered.filter(r => r.status === 'Rejected');
      }
    }

    if (dateFilter && dateFilter !== 'all') {
      const now = new Date();
      let cutoff = null;
      if (dateFilter === '7d') cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      else if (dateFilter === '30d') cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      else if (dateFilter === 'month') cutoff = new Date(now.getFullYear(), now.getMonth(), 1);
      if (cutoff) {
        filtered = filtered.filter(r => new Date(r.submittedAt || r.createdAt) >= cutoff);
      }
    }

    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      filtered = filtered.filter(r =>
        (r.requestId || '').toLowerCase().includes(q) ||
        (r.campaignLabel || '').toLowerCase().includes(q) ||
        (r.ownerName || '').toLowerCase().includes(q) ||
        (r.ownerEmail || '').toLowerCase().includes(q) ||
        (r.ownerPhone || '').includes(q)
      );
    }

    res.json({
      status: true,
      counts,
      kpis,
      count: filtered.length,
      requests: filtered,
      data: filtered
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/', handleListAdminWithdrawals);
router.get('/requests', handleListAdminWithdrawals);

// GET single withdrawal details (Admin split view)
const handleGetAdminWithdrawalDetail = async (req, res, next) => {
  try {
    const idParam = req.params.id;
    if (['bank-accounts', 'requests'].includes(idParam)) return next();

    let doc = null;
    if (mongoose.Types.ObjectId.isValid(idParam)) {
      doc = await WithdrawalRequest.findById(idParam)
        .populate('campaignId', 'title description imageUrl images goal raised donorsCount endDate status isVerified isDeactivated');
    }
    if (!doc) {
      doc = await WithdrawalRequest.findOne({ requestId: idParam })
        .populate('campaignId', 'title description imageUrl images goal raised donorsCount endDate status isVerified isDeactivated');
    }
    if (!doc) return res.status(404).json({ status: false, message: 'Withdrawal request not found' });

    const formatted = formatWithdrawalRequest(doc);
    res.json({ status: true, data: formatted });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/requests/:id', handleGetAdminWithdrawalDetail);
router.get('/:id', handleGetAdminWithdrawalDetail);

// PUT /requests/:id/checklist — Update Admin Verification Checklist checkboxes
router.put('/requests/:id/checklist', async (req, res) => {
  try {
    const doc = await WithdrawalRequest.findById(req.params.id);
    if (!doc) return res.status(404).json({ status: false, message: 'Withdrawal request not found' });

    const { campaignCompletedOrStopped, documentsVerified, bankAccountVerified, noPendingDisputes } = req.body;
    if (!doc.adminChecklist) doc.adminChecklist = {};
    if (campaignCompletedOrStopped !== undefined) doc.adminChecklist.campaignCompletedOrStopped = Boolean(campaignCompletedOrStopped);
    if (documentsVerified !== undefined) doc.adminChecklist.documentsVerified = Boolean(documentsVerified);
    if (bankAccountVerified !== undefined) doc.adminChecklist.bankAccountVerified = Boolean(bankAccountVerified);
    if (noPendingDisputes !== undefined) doc.adminChecklist.noPendingDisputes = Boolean(noPendingDisputes);

    await doc.save();
    res.json({ status: true, message: 'Checklist updated', data: formatWithdrawalRequest(doc) });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// PUT/POST /requests/:id/approve — Approve & Initiate Transfer
const handleApproveWithdrawal = async (req, res) => {
  try {
    const doc = await WithdrawalRequest.findById(req.params.id);
    if (!doc) return res.status(404).json({ status: false, message: 'Withdrawal request not found' });

    if (doc.status === 'Rejected') {
      return res.status(400).json({ status: false, message: 'Cannot approve an already rejected withdrawal request' });
    }

    const now = new Date();
    const {
      transferReference = '',
      markCompleted = false,
      adminChecklist
    } = req.body || {};

    if (adminChecklist && typeof adminChecklist === 'object') {
      doc.adminChecklist = { ...(doc.adminChecklist || {}), ...adminChecklist };
    }

    doc.approvedAt = doc.approvedAt || now;
    doc.transferInitiatedAt = doc.transferInitiatedAt || now;
    doc.reviewedBy = req.user?.name || req.user?.email || 'Admin';
    if (transferReference) doc.transferReference = String(transferReference).trim();

    if (markCompleted) {
      doc.status = 'Completed';
      doc.completedAt = now;
    } else {
      doc.status = 'Approved';
    }
    doc.rejectionReason = '';
    await doc.save();

    // Update Campaign withdrawal tracking if campaign-level
    if (doc.campaignId) {
      const campaign = await Campaign.findById(doc.campaignId);
      if (campaign) {
        campaign.withdrawalStatus = 'Approved';
        const lastReq = campaign.withdrawalRequests?.[campaign.withdrawalRequests.length - 1];
        if (lastReq && lastReq.status === 'Pending') {
          lastReq.status = 'Approved';
          lastReq.releasedAt = now;
        }
        await campaign.save();
      }
    }

    // Sync to NGO payoutHistory if NGO exists
    if (doc.ngoId) {
      const ngo = await NGO.findById(doc.ngoId);
      if (ngo) {
        if (!Array.isArray(ngo.payoutHistory)) ngo.payoutHistory = [];
        const existingPo = ngo.payoutHistory.find(p => p.payoutId === doc.requestId);
        if (existingPo) {
          existingPo.status = 'Approved';
          existingPo.releasedDate = now;
        } else {
          ngo.payoutHistory.push({
            payoutId: doc.requestId,
            amount: doc.requestedAmount,
            status: 'Approved',
            requestedDate: doc.submittedAt || doc.createdAt,
            releasedDate: now
          });
        }
        await ngo.save();
      }
    }

    // Log Transaction entry if not already recorded
    const txId = `WDTX-${doc.requestId.replace('WD-', '')}`;
    const existingTx = await Transaction.findOne({ transactionId: txId });
    if (!existingTx) {
      await new Transaction({
        transactionId: txId,
        type: 'Wallet Payment',
        user: doc.ownerName || 'NGO',
        userId: doc.userId,
        mobile: doc.ownerPhone || '',
        email: doc.ownerEmail || '',
        donorType: doc.userRole === 'corporate' ? 'Corporate' : (doc.userRole === 'ngo' ? 'NGO' : 'Individual'),
        recipient: doc.bankSnapshot?.bankName ? `${doc.bankSnapshot.bankName} (XXXX ${doc.bankSnapshot.last4})` : 'Bank Account',
        recipientType: doc.campaignId ? 'Campaign' : 'NGO',
        campaignId: doc.campaignId || null,
        ngoId: doc.ngoId || null,
        item: `Withdrawal ${doc.requestId} (${doc.campaignTitle || 'NGO Fund'})`,
        amount: doc.requestedAmount,
        paymentMethod: 'Bank Transfer (NEFT/IMPS)',
        gatewayRefId: doc.transferReference || '',
        status: 'Success',
        date: now,
        notes: `Net payout after ${doc.platformFeePercent}% platform fee`
      }).save();
    }

    try {
      await createAndSendNotification({
        userId: doc.userId,
        title: 'Withdrawal Request Approved ✅',
        body: `Your withdrawal request ${doc.requestId} (${formatINR(doc.requestedAmount)}) has been approved! Amount will be transferred within 2-5 working days.`,
        type: 'withdrawal',
        screen: 'withdrawal_details',
        dataId: String(doc._id)
      });
    } catch (e) {}

    res.json({
      status: true,
      message: 'Withdrawal request approved and bank transfer initiated.',
      data: formatWithdrawalRequest(doc)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/requests/:id/approve', handleApproveWithdrawal);
router.post('/requests/:id/approve', handleApproveWithdrawal);

// PUT/POST /requests/:id/complete — Mark Approved Withdrawal as Completed (Settled)
const handleCompleteWithdrawal = async (req, res) => {
  try {
    const doc = await WithdrawalRequest.findById(req.params.id);
    if (!doc) return res.status(404).json({ status: false, message: 'Withdrawal request not found' });

    const now = new Date();
    const { transferReference } = req.body || {};
    if (transferReference) doc.transferReference = String(transferReference).trim();
    doc.status = 'Completed';
    doc.approvedAt = doc.approvedAt || now;
    doc.transferInitiatedAt = doc.transferInitiatedAt || now;
    doc.completedAt = now;
    await doc.save();

    try {
      await createAndSendNotification({
        userId: doc.userId,
        title: 'Withdrawal Transferred 🎉',
        body: `${formatINR(doc.requestedAmount)} for request ${doc.requestId} has been transferred to your bank account.${doc.transferReference ? ` Ref: ${doc.transferReference}` : ''}`,
        type: 'withdrawal',
        screen: 'withdrawal_details',
        dataId: String(doc._id)
      });
    } catch (e) {}

    res.json({
      status: true,
      message: 'Withdrawal marked as Completed.',
      data: formatWithdrawalRequest(doc)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/requests/:id/complete', handleCompleteWithdrawal);
router.post('/requests/:id/complete', handleCompleteWithdrawal);

// PUT/POST /requests/:id/reject — Reject Withdrawal Request with Reason
const handleRejectWithdrawal = async (req, res) => {
  try {
    const reason = String(req.body.rejectionReason || req.body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ status: false, message: 'Rejection reason is required' });
    }

    const doc = await WithdrawalRequest.findById(req.params.id);
    if (!doc) return res.status(404).json({ status: false, message: 'Withdrawal request not found' });

    if (doc.status === 'Completed') {
      return res.status(400).json({ status: false, message: 'Cannot reject a completed transfer' });
    }

    const now = new Date();
    doc.status = 'Rejected';
    doc.rejectionReason = reason;
    doc.rejectedAt = now;
    doc.reviewedBy = req.user?.name || req.user?.email || 'Admin';
    await doc.save();

    // Update Campaign withdrawal tracking back to Rejected so owner can resubmit
    if (doc.campaignId) {
      const campaign = await Campaign.findById(doc.campaignId);
      if (campaign) {
        campaign.withdrawalStatus = 'Rejected';
        const lastReq = campaign.withdrawalRequests?.[campaign.withdrawalRequests.length - 1];
        if (lastReq && lastReq.status === 'Pending') {
          lastReq.status = 'Rejected';
        }
        await campaign.save();
      }
    }

    try {
      await createAndSendNotification({
        userId: doc.userId,
        title: 'Withdrawal Request Rejected ⚠️',
        body: `Your withdrawal request ${doc.requestId} (${formatINR(doc.requestedAmount)}) was rejected. Reason: ${reason}`,
        type: 'withdrawal',
        screen: 'withdrawal_details',
        dataId: String(doc._id)
      });
    } catch (e) {}

    res.json({
      status: true,
      message: 'Withdrawal request rejected and withdrawable balance restored.',
      data: formatWithdrawalRequest(doc)
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.put('/requests/:id/reject', handleRejectWithdrawal);
router.post('/requests/:id/reject', handleRejectWithdrawal);

module.exports = router;
