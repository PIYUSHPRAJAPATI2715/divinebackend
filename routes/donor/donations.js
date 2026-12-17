const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const NGO = require('../../models/NGO');
const Campaign = require('../../models/Campaign');
const DanItem = require('../../models/DanItem');
const DanDonation = require('../../models/DanDonation');
const Transaction = require('../../models/Transaction');
const EmailTemplate = require('../../models/EmailTemplate');
const { createAndSendNotification } = require('../../utils/notification');
const { sendDonationReceiptEmail } = require('../../utils/mailer');
const adminEmailTemplateRoutes = require('../admin/emailTemplates');

const JWT_SECRET = process.env.JWT_SECRET || 'divine_nakshatra_secret_key_2026';

// Optional JWT extraction so both authenticated routes (/api/donor/...) and gateway callbacks work
const resolveRequestUser = async (req) => {
  if (req.user && (req.user._id || req.user.id)) {
    const uid = req.user._id || req.user.id;
    const found = await User.findById(uid);
    if (found) return found;
  }
  const authHeader = req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, JWT_SECRET);
      const uid = decoded._id || decoded.id;
      if (uid) {
        const found = await User.findById(uid);
        if (found) return found;
      }
    } catch (err) {}
  }
  if (req.body?.userId && mongoose.Types.ObjectId.isValid(String(req.body.userId))) {
    return User.findById(req.body.userId);
  }
  return null;
};

/**
 * Unified Payment Gateway (& Direct) Donation Handler
 * Supports Campaign donations, Direct NGO donations, and Daan donations via Razorpay / UPI / Card / NetBanking / Gateway
 * Route aliases:
 *   POST /api/donations/gateway
 *   POST /api/donate
 *   POST /api/donor/donate
 *   POST /api/donor/donations/gateway
 *   POST /api/donor/donate/gateway
 *   POST /api/auth/gateway/donate
 *   POST /api/auth/donate
 */
const handleGatewayDonation = async (req, res) => {
  try {
    const {
      donationType,
      campaignId,
      ngoId,
      items,
      amount,
      paymentMethod,
      paymentMode,
      paymentGateway,
      gatewayName,
      gatewayRefId,
      razorpayPaymentId,
      razorpay_payment_id,
      paymentId,
      transactionRef,
      utrNumber,
      gatewayOrderId,
      razorpayOrderId,
      razorpay_order_id,
      orderId,
      gatewaySignature,
      razorpaySignature,
      razorpay_signature,
      transactionId: customTxId,
      paymentStatus = 'Success',
      gatewayFee = 0,
      netAmount,
      donorName,
      donorPhone,
      donorEmail,
      panNumber,
      fundCategory,
      frequency = 'One-Time',
      eventType = 'Others',
      eventName = '',
      eventDate = null,
      notes = ''
    } = req.body || {};

    const resolvedGatewayRefId = String(
      gatewayRefId || razorpayPaymentId || razorpay_payment_id || paymentId || transactionRef || utrNumber || ''
    ).trim();
    const resolvedOrderId = String(gatewayOrderId || razorpayOrderId || razorpay_order_id || orderId || '').trim();
    const resolvedSignature = String(gatewaySignature || razorpaySignature || razorpay_signature || '').trim();
    const resolvedGatewayName = String(gatewayName || paymentGateway || '').trim();
    const rawMethod = String(paymentMethod || paymentMode || resolvedGatewayName || 'Razorpay').trim();
    const isWallet = ['wallet', 'divine wallet', 'wallet_balance'].includes(rawMethod.toLowerCase());

    const normalizedStatus = ['Pending', 'Success', 'Failed'].includes(paymentStatus) ? paymentStatus : 'Success';

    const user = await resolveRequestUser(req);

    // Idempotency check if gatewayRefId is passed for a successful payment
    if (resolvedGatewayRefId && normalizedStatus === 'Success') {
      const existingTx = await Transaction.findOne({
        gatewayRefId: resolvedGatewayRefId,
        type: 'Donation',
        status: 'Success'
      }).lean();

      if (existingTx) {
        const existingDan = await DanDonation.findOne({ transactionId: existingTx.transactionId }).lean();
        return res.json({
          status: true,
          duplicate: true,
          message: 'Payment already recorded for this gateway transaction ID.',
          transactionId: existingTx.transactionId,
          receiptNo: existingDan?.donationId || `REC-${existingTx.transactionId}`,
          gatewayRefId: existingTx.gatewayRefId,
          amount: existingTx.amount,
          formattedAmount: `₹${Number(existingTx.amount || 0).toLocaleString('en-IN')}`,
          paymentMethod: existingTx.paymentMethod,
          paymentStatus: existingTx.status,
          data: existingTx,
          danDonation: existingDan || null
        });
      }
    }

    // Resolve Daan items if provided
    let resolvedItems = [];
    let itemsTotal = 0;
    let derivedPrimaryNgoId = null;
    let derivedDaanCategory = 'Daan';

    if (Array.isArray(items) && items.length > 0) {
      for (const itemInput of items) {
        const itemObjId = itemInput.itemId || itemInput._id || itemInput.id;
        const qty = Number(itemInput.quantity || 1);
        if (!itemObjId || qty <= 0) {
          return res.status(400).json({ status: false, message: 'Valid itemId and positive quantity are required in items.' });
        }
        const dbItem = await DanItem.findById(itemObjId).populate({
          path: 'subcategoryId',
          populate: { path: 'categoryId', select: 'name' }
        });
        if (!dbItem) {
          return res.status(404).json({ status: false, message: `Dan Item not found: ${itemObjId}` });
        }
        if (dbItem.ngoId && !derivedPrimaryNgoId) derivedPrimaryNgoId = dbItem.ngoId;
        if (dbItem.subcategoryId?.categoryId?.name && derivedDaanCategory === 'Daan') {
          derivedDaanCategory = dbItem.subcategoryId.categoryId.name;
        }
        const sub = Number(dbItem.price) * qty;
        itemsTotal += sub;
        resolvedItems.push({
          itemId: dbItem._id,
          name: dbItem.name,
          price: Number(dbItem.price),
          quantity: qty,
          subtotal: sub
        });
      }
    }

    const numericAmount = Number(amount || itemsTotal || 0);
    if (!numericAmount || isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ status: false, message: 'A positive donation amount is required.' });
    }

    // Identify target type: Campaign, NGO, or Daan
    let targetCategory = 'Campaign';
    const explicitType = String(donationType || '').trim().toLowerCase();
    if (resolvedItems.length > 0 || explicitType === 'daan' || explicitType === 'dan') {
      targetCategory = 'Daan';
    } else if (ngoId && !campaignId) {
      targetCategory = 'NGO';
    } else if (campaignId) {
      targetCategory = 'Campaign';
    } else if (explicitType === 'ngo') {
      targetCategory = 'NGO';
    } else {
      return res.status(400).json({
        status: false,
        message: 'Please provide campaignId, ngoId, or Daan items to record this donation.'
      });
    }

    // Deduct from wallet ONLY if caller explicitly passed paymentMethod: 'Wallet'
    if (isWallet && normalizedStatus === 'Success') {
      if (!user) {
        return res.status(401).json({ status: false, message: 'Authentication required for Wallet payments.' });
      }
      if ((user.walletBalance || 0) < numericAmount) {
        return res.status(400).json({ status: false, message: 'Insufficient wallet balance. Please top up or pay via gateway.' });
      }
      user.walletBalance -= numericAmount;
      await user.save();
    }

    const finalDonorName = String(donorName || user?.organizationName || user?.name || user?.phone || 'Anonymous Donor').trim();
    const finalDonorPhone = String(donorPhone || user?.phone || '').trim();
    const finalDonorEmail = String(donorEmail || user?.email || '').trim();
    const finalPan = String(panNumber || user?.panNumber || '').trim();
    const donorTypeMap = { corporate: 'Corporate', ngo: 'NGO' };
    const resolvedDonorType = donorTypeMap[user?.role] || 'Individual';

    const ts = Date.now().toString();
    const rand = Math.floor(10 + Math.random() * 89);
    const transactionId = String(customTxId || `TXN-${ts.slice(-6)}${rand}`).trim();
    const donationId = `DON-${ts.slice(-6)}${rand}`;

    const auditNotes = [
      resolvedGatewayName ? `Gateway: ${resolvedGatewayName}` : '',
      resolvedOrderId ? `Order: ${resolvedOrderId}` : '',
      resolvedSignature ? `Sig: ${resolvedSignature.slice(0, 16)}...` : '',
      notes || ''
    ].filter(Boolean).join(' | ');

    let savedTx = null;
    let savedDan = null;
    let resolvedCampaign = null;
    let resolvedNgo = null;
    let targetTitle = '';
    let resolvedNgoName = '';

    if (targetCategory === 'Campaign') {
      if (mongoose.Types.ObjectId.isValid(String(campaignId))) {
        resolvedCampaign = await Campaign.findById(campaignId);
      }
      if (!resolvedCampaign) {
        resolvedCampaign = await Campaign.findOne({ campaignId });
      }
      if (!resolvedCampaign) {
        return res.status(404).json({ status: false, message: 'Fundraising campaign not found' });
      }

      if (normalizedStatus === 'Success') {
        const currentRaised = Number(String(resolvedCampaign.raised || '0').replace(/[^0-9.]/g, '')) || 0;
        resolvedCampaign.raised = `₹${Math.round(currentRaised + numericAmount).toLocaleString('en-IN')}`;
        resolvedCampaign.donorsCount = (resolvedCampaign.donorsCount || 0) + 1;
        await resolvedCampaign.save();
      }

      let campaignNgoId = resolvedCampaign.ngoId || null;
      resolvedNgoName = resolvedCampaign.organizationName || resolvedCampaign.user || '';
      try {
        const ngoDoc = campaignNgoId
          ? await NGO.findById(campaignNgoId)
          : await NGO.findOne({ $or: [{ name: resolvedCampaign.user }, { organizationName: resolvedCampaign.user }] });
        if (ngoDoc) {
          campaignNgoId = ngoDoc._id;
          resolvedNgoName = ngoDoc.organizationName || ngoDoc.name || resolvedNgoName;
          if (normalizedStatus === 'Success' && Array.isArray(ngoDoc.campaigns)) {
            const cmpIdx = ngoDoc.campaigns.findIndex(c => c.campaignId === resolvedCampaign.campaignId);
            if (cmpIdx !== -1) {
              ngoDoc.campaigns[cmpIdx].raised = resolvedCampaign.raised;
              await ngoDoc.save();
            }
          }
        }
      } catch (e) {}

      targetTitle = resolvedCampaign.title;
      savedTx = await new Transaction({
        transactionId,
        userId: user?._id || null,
        type: 'Donation',
        user: finalDonorName,
        mobile: finalDonorPhone,
        email: finalDonorEmail,
        donorType: resolvedDonorType,
        recipient: resolvedCampaign.title,
        recipientType: 'Campaign',
        campaignId: resolvedCampaign._id,
        ngoId: campaignNgoId,
        fundCategory: fundCategory || resolvedCampaign.category || 'Campaign',
        item: resolvedCampaign.title,
        amount: numericAmount,
        paymentMethod: rawMethod,
        gatewayFee: Number(gatewayFee) || 0,
        netAmount: netAmount !== undefined ? Number(netAmount) : Math.max(0, numericAmount - (Number(gatewayFee) || 0)),
        gatewayRefId: resolvedGatewayRefId,
        status: normalizedStatus,
        date: new Date(),
        notes: auditNotes
      }).save();
    } else if (targetCategory === 'NGO') {
      if (mongoose.Types.ObjectId.isValid(String(ngoId))) {
        resolvedNgo = await NGO.findById(ngoId);
      }
      if (!resolvedNgo) {
        resolvedNgo = await NGO.findOne({ ngoId });
      }
      if (!resolvedNgo) {
        return res.status(404).json({ status: false, message: 'NGO not found' });
      }

      resolvedNgoName = resolvedNgo.organizationName || resolvedNgo.name || 'NGO Partner';
      targetTitle = resolvedNgoName;

      savedTx = await new Transaction({
        transactionId,
        userId: user?._id || null,
        type: 'Donation',
        user: finalDonorName,
        mobile: finalDonorPhone,
        email: finalDonorEmail,
        donorType: resolvedDonorType,
        recipient: resolvedNgoName,
        recipientType: 'NGO',
        ngoId: resolvedNgo._id,
        fundCategory: fundCategory || 'Direct NGO Donation',
        item: resolvedNgoName,
        amount: numericAmount,
        paymentMethod: rawMethod,
        gatewayFee: Number(gatewayFee) || 0,
        netAmount: netAmount !== undefined ? Number(netAmount) : Math.max(0, numericAmount - (Number(gatewayFee) || 0)),
        gatewayRefId: resolvedGatewayRefId,
        status: normalizedStatus,
        date: new Date(),
        notes: auditNotes
      }).save();

      savedDan = await new DanDonation({
        donationId,
        donorId: user?._id || null,
        donorName: finalDonorName,
        donorPhone: finalDonorPhone,
        donorEmail: finalDonorEmail,
        items: [{
          itemId: user?._id || resolvedNgo._id,
          name: resolvedNgoName,
          price: numericAmount,
          quantity: 1,
          subtotal: numericAmount
        }],
        totalAmount: numericAmount,
        frequency: frequency || 'One-Time',
        eventType: eventType || 'Others',
        eventName: eventName || '',
        eventDate: eventDate ? new Date(eventDate) : null,
        paymentMethod: rawMethod,
        paymentStatus: normalizedStatus,
        ngoId: resolvedNgo._id,
        transactionId
      }).save();
    } else {
      // Daan Donation via Gateway
      const finalNgoId = ngoId || derivedPrimaryNgoId || null;
      const itemDesc = resolvedItems.map(i => `${i.name} (x${i.quantity})`).join(', ') || 'Sacred Daan Seva';
      targetTitle = itemDesc;

      savedTx = await new Transaction({
        transactionId,
        userId: user?._id || null,
        type: 'Donation',
        user: finalDonorName,
        mobile: finalDonorPhone,
        email: finalDonorEmail,
        donorType: resolvedDonorType,
        recipient: `Daan: ${fundCategory || derivedDaanCategory}`,
        recipientType: 'Daan Seva',
        ngoId: finalNgoId,
        fundCategory: fundCategory || derivedDaanCategory,
        item: `Dan: ${itemDesc.slice(0, 100)}`,
        amount: numericAmount,
        paymentMethod: rawMethod,
        gatewayFee: Number(gatewayFee) || 0,
        netAmount: netAmount !== undefined ? Number(netAmount) : Math.max(0, numericAmount - (Number(gatewayFee) || 0)),
        gatewayRefId: resolvedGatewayRefId,
        status: normalizedStatus,
        date: new Date(),
        notes: auditNotes
      }).save();

      savedDan = await new DanDonation({
        donationId,
        donorId: user?._id || null,
        donorName: finalDonorName,
        donorPhone: finalDonorPhone,
        donorEmail: finalDonorEmail,
        items: resolvedItems,
        totalAmount: numericAmount,
        frequency: frequency || 'One-Time',
        eventType: eventType || 'Others',
        eventName: eventName || '',
        eventDate: eventDate ? new Date(eventDate) : null,
        paymentMethod: rawMethod,
        paymentStatus: normalizedStatus,
        ngoId: finalNgoId,
        transactionId
      }).save();
    }

    const receiptNo = savedDan ? savedDan.donationId : `REC-${transactionId}`;

    // Dispatch Push Notification + Receipt Email if donation succeeded
    if (normalizedStatus === 'Success') {
      try {
        const emailPayload = {
          donationCategory: targetCategory,
          amount: numericAmount,
          targetTitle,
          campaignTitle: targetCategory === 'Campaign' ? targetTitle : '',
          ngoName: resolvedNgoName,
          transactionId,
          receiptNo,
          donorName: finalDonorName,
          donorEmail: finalDonorEmail,
          panNumber: finalPan,
          date: new Date()
        };

        if (user) {
          await createAndSendNotification({
            userId: user._id,
            title: 'Donation Successful! 🎁',
            body: `Thank you ${finalDonorName}! Your donation of ₹${numericAmount.toLocaleString('en-IN')} towards "${targetTitle}" via ${rawMethod} was successful.`,
            type: 'donation',
            screen: 'my_donations',
            dataId: String(savedDan?._id || resolvedCampaign?._id || savedTx._id),
            emailData: emailPayload
          });
        } else if (finalDonorEmail) {
          await sendDonationReceiptEmail(finalDonorEmail, finalDonorName, numericAmount, targetTitle, transactionId, emailPayload);
        }
      } catch (notifErr) {
        console.error('Gateway donation notification error:', notifErr.message);
      }
    }

    // Load dynamic receipt title & description from Admin EmailTemplate
    let receiptTitle = targetCategory === 'NGO'
      ? 'NGO Institutional Daan Receipt'
      : (targetCategory === 'Daan' ? 'Sacred Daan Patra Confirmation Receipt' : 'Official Campaign Donation & 80G Receipt');
    let receiptDescription = 'Thank you for choosing to support our noble causes. This receipt serves as an official confirmation of your voluntary contribution.';
    let taxExemption80G = true;
    try {
      if (typeof adminEmailTemplateRoutes.ensureDefaultTemplates === 'function') {
        await adminEmailTemplateRoutes.ensureDefaultTemplates();
      }
      const tpl = await EmailTemplate.findOne({ category: targetCategory, isActive: true }).sort({ isDefault: -1, createdAt: -1 }).lean();
      if (tpl) {
        receiptTitle = tpl.receiptTitle || receiptTitle;
        receiptDescription = tpl.receiptNote || receiptDescription;
        taxExemption80G = tpl.taxExemption80G !== false;
      }
    } catch (e) {}

    return res.status(201).json({
      status: true,
      message: normalizedStatus === 'Success'
        ? `Successfully donated ₹${numericAmount.toLocaleString('en-IN')} towards "${targetTitle}" via ${rawMethod}`
        : `Donation recorded with status: ${normalizedStatus}`,
      transactionId,
      receiptNo,
      gatewayRefId: resolvedGatewayRefId,
      gatewayOrderId: resolvedOrderId,
      paymentMethod: rawMethod,
      paymentStatus: normalizedStatus,
      donationCategory: targetCategory,
      amount: numericAmount,
      formattedAmount: `₹${numericAmount.toLocaleString('en-IN')}`,
      walletDeducted: isWallet && normalizedStatus === 'Success' ? numericAmount : 0,
      remainingWalletBalance: user ? Number(user.walletBalance || 0) : 0,
      title: receiptTitle,
      description: receiptDescription,
      receipt: {
        receiptNo,
        title: receiptTitle,
        description: receiptDescription,
        taxExemption80G,
        panNumber: finalPan,
        item: targetTitle,
        amount: numericAmount,
        formattedAmount: `₹${numericAmount.toLocaleString('en-IN')}`,
        transactionId,
        gatewayRefId: resolvedGatewayRefId,
        paymentMethod: rawMethod,
        date: savedTx.date
      },
      data: savedTx,
      campaign: resolvedCampaign,
      ngo: resolvedNgo,
      danDonation: savedDan
    });
  } catch (err) {
    console.error('Gateway donation error:', err);
    return res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/donate', handleGatewayDonation);
router.post('/donations/gateway', handleGatewayDonation);
router.post('/donate/gateway', handleGatewayDonation);
router.post('/gateway', handleGatewayDonation);

router.handleGatewayDonation = handleGatewayDonation;
module.exports = router;
