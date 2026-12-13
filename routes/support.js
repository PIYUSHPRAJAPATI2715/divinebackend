const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const SupportSetting = require('../models/SupportSetting');
const SupportTicket = require('../models/SupportTicket');
const User = require('../models/User');
const adminContentRoutes = require('./admin/content');

const JWT_SECRET = process.env.JWT_SECRET || 'divine_nakshatra_secret_key_2026';

const extractOptionalUser = async (req) => {
  const authHeader = req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    const uid = decoded._id || decoded.id;
    if (!uid) return null;
    return await User.findById(uid).lean();
  } catch (err) {
    return null;
  }
};

const loadLiveSupportSettings = async () => {
  let settings = await SupportSetting.findOne({ key: 'global_support_settings' }).lean();
  if (!settings && typeof adminContentRoutes.ensureInitialContent === 'function') {
    await adminContentRoutes.ensureInitialContent();
    settings = await SupportSetting.findOne({ key: 'global_support_settings' }).lean();
  }
  if (!settings) {
    settings = {
      helplinePhone: '+91 9876543210',
      supportEmail: 'support@divinenakshatra.org',
      whatsappNumber: '+91 9876543210',
      operatingHours: 'Monday to Saturday, 9:00 AM - 7:00 PM IST',
      officeAddress: 'Divine Nakshatra Foundation, 108 Sacred Way, Spiritual Complex, New Delhi - 110001, India',
      escalationNote: 'For urgent medical or emergency donor assistance, helpline ticketing is monitored 24/7.',
      faqs: []
    };
  }
  return settings;
};

const filterActiveFaqs = (rawFaqs = [], category = '', search = '') => {
  let active = rawFaqs
    .filter(f => f && f.isActive !== false)
    .sort((a, b) => (a.order || 0) - (b.order || 0));

  if (category && category.toLowerCase() !== 'all') {
    const c = category.toLowerCase().trim();
    active = active.filter(f => (f.category || 'General').toLowerCase().trim() === c);
  }
  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    active = active.filter(f =>
      (f.question || '').toLowerCase().includes(q) ||
      (f.answer || '').toLowerCase().includes(q) ||
      (f.category || '').toLowerCase().includes(q)
    );
  }
  return active;
};

// 1. GET /info (aliases /config, /) — Public Support Desk Contact Config + Active FAQs
const handleGetSupportInfo = async (req, res) => {
  try {
    const settings = await loadLiveSupportSettings();
    const activeFaqs = filterActiveFaqs(settings.faqs || [], req.query.category, req.query.search);
    const categories = Array.from(new Set((settings.faqs || []).filter(f => f && f.isActive !== false).map(f => f.category || 'General')));

    const configData = {
      helplinePhone: settings.helplinePhone || '',
      supportEmail: settings.supportEmail || '',
      whatsappNumber: settings.whatsappNumber || '',
      operatingHours: settings.operatingHours || '',
      officeAddress: settings.officeAddress || '',
      escalationNote: settings.escalationNote || '',
      faqs: activeFaqs,
      faqCategories: categories
    };

    res.json({
      status: true,
      data: configData,
      ...configData,
      updatedAt: settings.updatedAt || new Date()
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/', handleGetSupportInfo);
router.get('/info', handleGetSupportInfo);
router.get('/config', handleGetSupportInfo);
router.get('/help-support', handleGetSupportInfo);

// 2. GET /faqs — Dedicated endpoint for User App FAQs & Help Articles screen
const handleGetFaqs = async (req, res) => {
  try {
    const settings = await loadLiveSupportSettings();
    const allActive = filterActiveFaqs(settings.faqs || []);
    const filtered = filterActiveFaqs(settings.faqs || [], req.query.category, req.query.search);
    const categories = ['All', ...Array.from(new Set(allActive.map(f => f.category || 'General')))];

    res.json({
      status: true,
      count: filtered.length,
      categories,
      faqs: filtered,
      data: filtered
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.get('/faqs', handleGetFaqs);

// 3. POST /contact (alias /tickets, /inquiry) — Submit Support Inquiry / Ticket from App
const handleCreateTicket = async (req, res) => {
  try {
    const authUser = await extractOptionalUser(req);
    const {
      name,
      userName,
      email,
      userEmail,
      phone,
      userPhone,
      subject,
      message,
      category = 'General'
    } = req.body;

    const finalName = String(name || userName || authUser?.organizationName || authUser?.name || '').trim();
    const finalEmail = String(email || userEmail || authUser?.email || '').trim();
    const finalPhone = String(phone || userPhone || authUser?.phone || '').trim();
    const finalMessage = String(message || '').trim();

    if (!finalName || (!finalEmail && !finalPhone) || !finalMessage) {
      return res.status(400).json({
        status: false,
        message: 'Name, Contact Info (Email or Phone), and Message are required.'
      });
    }

    const ticketCode = `TKT-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
    const ticket = new SupportTicket({
      ticketId: ticketCode,
      ticketNumber: ticketCode,
      user: authUser?._id || null,
      userName: finalName,
      userEmail: finalEmail,
      userPhone: finalPhone,
      category: category || 'General',
      subject: String(subject || 'General Inquiry').trim(),
      message: finalMessage,
      status: 'Open'
    });

    await ticket.save();

    res.status(201).json({
      status: true,
      message: 'Your inquiry has been received. Our support team will connect with you shortly.',
      ticketId: ticketCode,
      ticketNumber: ticketCode,
      data: ticket
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
};

router.post('/contact', handleCreateTicket);
router.post('/tickets', handleCreateTicket);
router.post('/inquiry', handleCreateTicket);

// 4. GET /my-tickets — List logged-in user's submitted support tickets + Admin replies
router.get('/my-tickets', async (req, res) => {
  try {
    const authUser = await extractOptionalUser(req);
    if (!authUser) {
      return res.status(401).json({ status: false, message: 'Authentication required' });
    }
    const orConds = [{ user: authUser._id }];
    if (authUser.phone) orConds.push({ userPhone: authUser.phone });
    if (authUser.email) orConds.push({ userEmail: authUser.email });

    const tickets = await SupportTicket.find({ $or: orConds }).sort({ createdAt: -1 }).lean();
    res.json({
      status: true,
      count: tickets.length,
      tickets,
      data: tickets
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.handleGetSupportInfo = handleGetSupportInfo;
router.handleGetFaqs = handleGetFaqs;
router.handleCreateTicket = handleCreateTicket;
module.exports = router;
