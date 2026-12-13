const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const DanCategory = require('../models/DanCategory');
const DanSubcategory = require('../models/DanSubcategory');
const DanItem = require('../models/DanItem');
const DanDonation = require('../models/DanDonation');
const NGO = require('../models/NGO');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const DanCart = require('../models/DanCart');
const Admin = require('../models/Admin');
const Banner = require('../models/Banner');

const JWT_SECRET = process.env.JWT_SECRET || 'divine_nakshatra_secret_key_2026';

// Helper to save base64 data URLs as lightweight physical files
const processImageUpload = (imageStr, req) => {
  if (!imageStr || typeof imageStr !== 'string') return imageStr;
  const trimmed = imageStr.trim();
  if (trimmed.startsWith('data:image/')) {
    try {
      const matches = trimmed.match(/^data:image\/([A-Za-z-+\/]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1].replace('svg+xml', 'svg');
        const buffer = Buffer.from(matches[2], 'base64');
        const filename = `dan_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`;
        const uploadsDir = path.join(__dirname, '../uploads');
        if (!fs.existsSync(uploadsDir)) {
          fs.mkdirSync(uploadsDir, { recursive: true });
        }
        fs.writeFileSync(path.join(uploadsDir, filename), buffer);
        const protocol = req && (req.secure || req.headers['x-forwarded-proto'] === 'https') ? 'https' : 'http';
        const host = req ? (req.get('host') || '195.35.20.150:8000') : '195.35.20.150:8000';
        return `${protocol}://${host}/uploads/${filename}`;
      }
    } catch (e) {
      console.error('Failed to save base64 image in Daan:', e.message);
    }
  }
  return trimmed;
};

// High-Speed In-Memory Cache for Daan APIs (60s TTL)
const danCache = {
  categories: null,
  categoriesExpiresAt: 0,
  subcategories: new Map(),
  items: new Map()
};

const invalidateDanCache = () => {
  danCache.categories = null;
  danCache.categoriesExpiresAt = 0;
  danCache.subcategories.clear();
  danCache.items.clear();
};

// Helper middleware to extract user context optionally (non-blocking for public routes)
const extractUser = async (req, res, next) => {
  const authHeader = req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = { ...decoded, _id: decoded._id || decoded.id, id: decoded.id || decoded._id };
    } catch (err) {}
  }
  next();
};

const isAdminRole = (role) => ['admin', 'superadmin', 'social_admin', 'astro_admin'].includes(role);

// Required authentication check for management actions
const requireNGOOrAdmin = async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ status: false, message: 'Access denied. Authentication token required.' });
  }
  if (!isAdminRole(req.user.role) && req.user.role !== 'ngo') {
    return res.status(403).json({ status: false, message: 'Access denied: NGO or Admin role required' });
  }
  next();
};

const requireAdmin = async (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ status: false, message: 'Access denied. Authentication token required.' });
  }
  if (!isAdminRole(req.user.role)) {
    return res.status(403).json({ status: false, message: 'Access denied: Admin role required' });
  }
  next();
};

// Helper function to check resource ownership for edit/delete operations
const checkOwnership = async (req, resource) => {
  if (isAdminRole(req.user.role)) return true;
  if (req.user.role === 'ngo') {
    const ngo = await NGO.findOne({ $or: [{ phone: req.user.phone }, { email: req.user.email }] });
    if (ngo && resource.ngoId && resource.ngoId.toString() === ngo._id.toString()) {
      return true;
    }
  }
  return false;
};

// Apply extractUser middleware to all routes
router.use(extractUser);

// Image Dimension & Standards Guide API
router.get('/image-standards', (req, res) => {
  res.json({
    status: true,
    data: {
      category: {
        title: 'Daan Category Image',
        aspectRatio: '1:1',
        recommendedWidth: 500,
        recommendedHeight: 500,
        minWidth: 200,
        minHeight: 200,
        guidance: 'Recommended: 500 × 500 px (Square 1:1) or 600 × 450 px (4:3). Use clean, center-aligned images without borders.'
      },
      subcategory: {
        title: 'Daan Sub-Category (Group) Image',
        aspectRatio: '16:9',
        recommendedWidth: 800,
        recommendedHeight: 450,
        minWidth: 400,
        minHeight: 225,
        guidance: 'Recommended: 800 × 450 px (Landscape 16:9) or 600 × 400 px (3:2). Perfect for card/banner displays in the app.'
      },
      item: {
        title: 'Daan Item Image',
        aspectRatio: '1:1',
        recommendedWidth: 500,
        recommendedHeight: 500,
        minWidth: 250,
        minHeight: 250,
        guidance: 'Recommended: 500 × 500 px (Square 1:1) or 600 × 450 px (4:3). Clear product/service photo for smooth mobile display.'
      }
    }
  });
});

// ----------------------------------------------------
// 1. Categories APIs
// ----------------------------------------------------

// List active categories (high performance with parallel queries and in-memory cache)
router.get('/categories', async (req, res) => {
  try {
    const now = Date.now();
    if (danCache.categories && danCache.categoriesExpiresAt > now) {
      return res.json(danCache.categories);
    }

    const nowDate = new Date();
    const [categories, topBanners, bottomBanners] = await Promise.all([
      DanCategory.find({ status: 'Active' }).populate('ngoId', 'name logo').lean(),
      Banner.find({
        $or: [
          { placement: { $in: ['DaanTop', 'daan_category_top', 'discover_page'] } },
          { location: { $in: ['DaanTop', 'daan_category_top', 'discover_page'] } }
        ],
        status: 'Active',
        $and: [
          { $or: [{ startDate: null }, { startDate: { $lte: nowDate } }] },
          { $or: [{ endDate: null }, { endDate: { $gte: nowDate } }] }
        ]
      }, { _id: 1, title: 1, imageUrl: 1, mediaUrl: 1, linkUrl: 1, targetRoute: 1, placement: 1, location: 1, campaignId: 1, ngoId: 1 }).sort({ displayOrder: 1, createdAt: -1 }).lean(),
      Banner.find({
        $or: [
          { placement: { $in: ['DaanBottom', 'daan_category_bottom'] } },
          { location: { $in: ['DaanBottom', 'daan_category_bottom'] } }
        ],
        status: 'Active',
        $and: [
          { $or: [{ startDate: null }, { startDate: { $lte: nowDate } }] },
          { $or: [{ endDate: null }, { endDate: { $gte: nowDate } }] }
        ]
      }, { _id: 1, title: 1, imageUrl: 1, mediaUrl: 1, linkUrl: 1, targetRoute: 1, placement: 1, location: 1 }).sort({ displayOrder: 1, createdAt: -1 }).lean()
    ]);
    
    const responsePayload = { 
      status: true, 
      banners: {
        top: topBanners,
        bottom: bottomBanners
      },
      data: categories 
    };

    danCache.categories = responsePayload;
    danCache.categoriesExpiresAt = now + 60000; // 60s TTL
    
    res.json(responsePayload);
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Create category
router.post('/categories', requireAdmin, async (req, res) => {
  try {
    const { name, icon, imageUrl, description } = req.body;
    if (!name) {
      return res.status(400).json({ status: false, message: 'Name is required' });
    }

    let ngoId = null;
    let creatorType = 'Admin';
    if (req.user.role === 'ngo') {
      creatorType = 'NGO';
      const ngo = await NGO.findOne({ $or: [{ phone: req.user.phone }, { email: req.user.email }] });
      if (!ngo) {
        return res.status(404).json({ status: false, message: 'NGO profile not found' });
      }
      ngoId = ngo._id;
    }

    const categoryId = `CAT-DAN-${Date.now().toString().slice(-4)}`;
    const finalImageUrl = processImageUpload(imageUrl, req);
    const newCategory = new DanCategory({
      categoryId,
      name,
      icon,
      imageUrl: finalImageUrl,
      description,
      creatorType,
      ngoId
    });
    await newCategory.save();
    invalidateDanCache();
    res.status(201).json({ status: true, message: 'Dan Category created successfully', data: newCategory });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Edit category
router.put('/categories/:id', requireAdmin, async (req, res) => {
  try {
    const category = await DanCategory.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ status: false, message: 'Category not found' });
    }
    const isOwner = await checkOwnership(req, category);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this category' });
    }

    if (req.body.imageUrl) {
      req.body.imageUrl = processImageUpload(req.body.imageUrl, req);
    }

    const updated = await DanCategory.findByIdAndUpdate(req.params.id, req.body, { new: true });
    invalidateDanCache();
    res.json({ status: true, message: 'Category updated successfully', data: updated });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Delete category
router.delete('/categories/:id', requireAdmin, async (req, res) => {
  try {
    const category = await DanCategory.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ status: false, message: 'Category not found' });
    }
    const isOwner = await checkOwnership(req, category);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this category' });
    }

    await DanCategory.findByIdAndDelete(req.params.id);
    invalidateDanCache();
    res.json({ status: true, message: 'Category deleted successfully' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// ----------------------------------------------------
// 2. Subcategories APIs
// ----------------------------------------------------

// List subcategories (filtered by categoryId, category, daanType, etc. with in-memory caching and .lean())
router.get('/subcategories', async (req, res) => {
  try {
    const { category, categoryId, category_id, id, daanType, type, parentCategoryId, parentId } = req.query;
    const catQuery = category || categoryId || category_id || id || daanType || type || parentCategoryId || parentId;
    const cacheKey = catQuery ? catQuery.trim() : 'all';

    const now = Date.now();
    const cached = danCache.subcategories.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return res.json({ status: true, data: cached.data });
    }

    let filter = { status: 'Active' };

    if (catQuery && catQuery.trim() !== '') {
      const trimmedCat = catQuery.trim();
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(trimmedCat);

      const foundCategory = await DanCategory.findOne({
        $or: [
          { categoryId: trimmedCat },
          { name: { $regex: new RegExp(`^${trimmedCat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          ...(isObjectId ? [{ _id: trimmedCat }] : [])
        ]
      }).select('_id').lean();

      if (foundCategory) {
        filter.categoryId = foundCategory._id;
      } else if (isObjectId) {
        filter.categoryId = trimmedCat;
      } else {
        return res.json({ status: true, data: [] });
      }
    }

    const subcategories = await DanSubcategory.find(filter)
      .populate('categoryId', 'name categoryId')
      .populate('ngoId', 'name logo')
      .lean();

    danCache.subcategories.set(cacheKey, { data: subcategories, expiresAt: now + 60000 });

    res.json({ status: true, data: subcategories });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Create subcategory (Admin only)
router.post('/subcategories', requireAdmin, async (req, res) => {
  try {
    const { categoryId, name, imageUrl, description } = req.body;
    if (!categoryId || !name) {
      return res.status(400).json({ status: false, message: 'CategoryId and Name are required' });
    }

    const category = await DanCategory.findById(categoryId);
    if (!category) {
      return res.status(404).json({ status: false, message: 'Parent Dan Category not found' });
    }

    let ngoId = null;
    let creatorType = 'Admin';
    if (req.user.role === 'ngo') {
      creatorType = 'NGO';
      const ngo = await NGO.findOne({ $or: [{ phone: req.user.phone }, { email: req.user.email }] });
      if (!ngo) {
        return res.status(404).json({ status: false, message: 'NGO profile not found' });
      }
      ngoId = ngo._id;
    }

    const subcategoryId = `SUB-DAN-${Date.now().toString().slice(-4)}`;
    const finalImageUrl = processImageUpload(imageUrl, req);
    const newSubcategory = new DanSubcategory({
      subcategoryId,
      categoryId,
      name,
      imageUrl: finalImageUrl,
      description,
      creatorType,
      ngoId
    });
    await newSubcategory.save();
    invalidateDanCache();
    res.status(201).json({ status: true, message: 'Dan Subcategory created successfully', data: newSubcategory });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Edit subcategory
router.put('/subcategories/:id', requireAdmin, async (req, res) => {
  try {
    const subcategory = await DanSubcategory.findById(req.params.id);
    if (!subcategory) {
      return res.status(404).json({ status: false, message: 'Subcategory not found' });
    }
    const isOwner = await checkOwnership(req, subcategory);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this subcategory' });
    }

    if (req.body.imageUrl) {
      req.body.imageUrl = processImageUpload(req.body.imageUrl, req);
    }

    const updated = await DanSubcategory.findByIdAndUpdate(req.params.id, req.body, { new: true });
    invalidateDanCache();
    res.json({ status: true, message: 'Subcategory updated successfully', data: updated });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Delete subcategory
router.delete('/subcategories/:id', requireAdmin, async (req, res) => {
  try {
    const subcategory = await DanSubcategory.findById(req.params.id);
    if (!subcategory) {
      return res.status(404).json({ status: false, message: 'Subcategory not found' });
    }
    const isOwner = await checkOwnership(req, subcategory);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this subcategory' });
    }

    await DanSubcategory.findByIdAndDelete(req.params.id);
    invalidateDanCache();
    res.json({ status: true, message: 'Subcategory deleted successfully' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// ----------------------------------------------------
// 3. Items APIs
// ----------------------------------------------------

// List items (filtered by subcategory or category with in-memory caching and .lean())
router.get('/items', async (req, res) => {
  try {
    const { 
      subcategory, subcategoryId, subcategory_id, subCategory, subCategoryId,
      category, categoryId, category_id, daanType, type, id 
    } = req.query;

    const targetSubcat = subcategory || subcategoryId || subcategory_id || subCategory || subCategoryId;
    const targetCat = category || categoryId || category_id || daanType || type || (targetSubcat ? null : id);
    const cacheKey = `${targetSubcat || ''}_${targetCat || ''}`;

    const now = Date.now();
    const cached = danCache.items.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return res.json({ status: true, data: cached.data });
    }

    let filter = { status: 'Active' };

    if (targetSubcat && targetSubcat.trim() !== '') {
      const trimmedSub = targetSubcat.trim();
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(trimmedSub);

      const foundSubcat = await DanSubcategory.findOne({
        $or: [
          { subcategoryId: trimmedSub },
          { name: { $regex: new RegExp(`^${trimmedSub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          ...(isObjectId ? [{ _id: trimmedSub }] : [])
        ]
      }).select('_id').lean();

      if (foundSubcat) {
        filter.subcategoryId = foundSubcat._id;
      } else if (isObjectId) {
        filter.subcategoryId = trimmedSub;
      } else {
        return res.json({ status: true, data: [] });
      }
    } else if (targetCat && targetCat.trim() !== '') {
      const trimmedCat = targetCat.trim();
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(trimmedCat);

      const foundCat = await DanCategory.findOne({
        $or: [
          { categoryId: trimmedCat },
          { name: { $regex: new RegExp(`^${trimmedCat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          ...(isObjectId ? [{ _id: trimmedCat }] : [])
        ]
      }).select('_id').lean();

      if (foundCat) {
        const subcats = await DanSubcategory.find({ categoryId: foundCat._id }).select('_id').lean();
        const subcatObjectIds = subcats.map(s => s._id);
        filter.subcategoryId = { $in: subcatObjectIds };
      } else {
        return res.json({ status: true, data: [] });
      }
    }

    const items = await DanItem.find(filter)
      .populate({
        path: 'subcategoryId',
        select: 'name categoryId',
        populate: { path: 'categoryId', select: 'name' }
      })
      .populate('ngoId', 'name logo')
      .lean();

    danCache.items.set(cacheKey, { data: items, expiresAt: now + 60000 });

    res.json({ status: true, data: items });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Create item (Admin or NGO)
router.post('/items', requireNGOOrAdmin, async (req, res) => {
  try {
    const { subcategoryId, name, description, price, unit, imageUrl } = req.body;
    if (!subcategoryId || !name || price === undefined) {
      return res.status(400).json({ status: false, message: 'subcategoryId, name, and price are required' });
    }

    const subcategory = await DanSubcategory.findById(subcategoryId);
    if (!subcategory) {
      return res.status(404).json({ status: false, message: 'Parent Dan Subcategory not found' });
    }

    let ngoId = null;
    let creatorType = 'Admin';
    if (req.user.role === 'ngo') {
      creatorType = 'NGO';
      const ngo = await NGO.findOne({ $or: [{ phone: req.user.phone }, { email: req.user.email }] });
      if (!ngo) {
        return res.status(404).json({ status: false, message: 'NGO profile not found' });
      }
      ngoId = ngo._id;
    }

    const itemId = `ITM-DAN-${Date.now().toString().slice(-4)}`;
    const finalImageUrl = processImageUpload(imageUrl, req);
    const newItem = new DanItem({
      itemId,
      subcategoryId,
      name,
      description,
      price: Number(price),
      unit: unit || 'Unit',
      imageUrl: finalImageUrl,
      creatorType,
      ngoId
    });
    await newItem.save();
    invalidateDanCache();
    res.status(201).json({ status: true, message: 'Dan Item created successfully', data: newItem });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Edit item
router.put('/items/:id', requireNGOOrAdmin, async (req, res) => {
  try {
    const item = await DanItem.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ status: false, message: 'Item not found' });
    }
    const isOwner = await checkOwnership(req, item);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this item' });
    }

    if (req.body.imageUrl) {
      req.body.imageUrl = processImageUpload(req.body.imageUrl, req);
    }

    const updated = await DanItem.findByIdAndUpdate(req.params.id, req.body, { new: true });
    invalidateDanCache();
    res.json({ status: true, message: 'Item updated successfully', data: updated });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Delete item
router.delete('/items/:id', requireNGOOrAdmin, async (req, res) => {
  try {
    const item = await DanItem.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ status: false, message: 'Item not found' });
    }
    const isOwner = await checkOwnership(req, item);
    if (!isOwner) {
      return res.status(403).json({ status: false, message: 'Access denied: You do not own this item' });
    }

    await DanItem.findByIdAndDelete(req.params.id);
    invalidateDanCache();
    res.json({ status: true, message: 'Item deleted successfully' });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// ----------------------------------------------------
// 4. Donation & Checkout APIs
// ----------------------------------------------------

// Checkout / Donate
router.post('/donate', async (req, res) => {
  try {
    const { 
      donorName, 
      donorPhone, 
      donorEmail, 
      items, 
      frequency, 
      eventType, 
      eventName, 
      eventDate, 
      paymentMethod,
      ngoId
    } = req.body;

    if (frequency && !['One-Time', 'Monthly'].includes(frequency)) {
      return res.status(400).json({ status: false, message: 'Invalid frequency. Must be One-Time or Monthly.' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: false, message: 'Items list is required and cannot be empty' });
    }

    let totalAmount = 0;
    const resolvedItems = [];
    let primaryNgoId = null;

    // Resolve items details
    for (const itemInput of items) {
      const { itemId, quantity } = itemInput;
      if (!itemId || !quantity || Number(quantity) <= 0) {
        return res.status(400).json({ status: false, message: 'Valid itemId and quantity are required for each item' });
      }

      const dbItem = await DanItem.findById(itemId);
      if (!dbItem) {
        return res.status(404).json({ status: false, message: `Dan Item not found: ${itemId}` });
      }

      if (dbItem.ngoId) {
        primaryNgoId = dbItem.ngoId;
      }

      const subtotal = dbItem.price * Number(quantity);
      totalAmount += subtotal;

      resolvedItems.push({
        itemId: dbItem._id,
        name: dbItem.name,
        price: dbItem.price,
        quantity: Number(quantity),
        subtotal
      });
    }

    let donorId = null;
    let userPan = '';
    let resolvedDonorType = 'Individual';
    let finalDonorName = donorName || 'Anonymous Donor';
    let finalDonorPhone = donorPhone || '';
    let finalDonorEmail = donorEmail || '';

    // If authenticated user is performing the checkout (supports req.user.id or req.user._id)
    const authUserId = req.user && (req.user._id || req.user.id);
    if (authUserId) {
      donorId = authUserId;
      const user = await User.findById(authUserId);
      if (user) {
        userPan = user.panNumber || '';
        resolvedDonorType = user.role === 'corporate' ? 'Corporate' : (user.role === 'ngo' ? 'NGO' : 'Individual');
        if (!donorName) finalDonorName = user.organizationName || user.name || user.phone;
        if (!donorPhone) finalDonorPhone = user.phone || '';
        if (!donorEmail) finalDonorEmail = user.email || '';

        // Deduct from wallet if requested
        if (paymentMethod === 'Wallet') {
          if ((user.walletBalance || 0) < totalAmount) {
            return res.status(400).json({ status: false, message: 'Insufficient wallet balance. Please top up.' });
          }
          user.walletBalance -= totalAmount;
          await user.save();
        }
      }
    }

    const ts = Date.now().toString();
    const donationId = `DON-${ts.slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
    const transactionId = `TXN-${ts.slice(-6)}${Math.floor(10 + Math.random() * 89)}`;

    // Derive fund category from first item's subcategory chain
    let fundCategory = 'Daan';
    if (resolvedItems.length > 0) {
      const firstItem = await DanItem.findById(resolvedItems[0].itemId).populate({
        path: 'subcategoryId',
        populate: { path: 'categoryId', select: 'name' }
      });
      if (firstItem?.subcategoryId?.categoryId?.name) {
        fundCategory = firstItem.subcategoryId.categoryId.name;
      }
    }

    // Create Transaction Ledger Entry
    const resolvedNgoId = ngoId || primaryNgoId || null;
    const itemDesc = resolvedItems.map(item => `${item.name} (x${item.quantity})`).join(', ');
    const newTx = new Transaction({
      transactionId,
      type: 'Donation',
      userId: donorId || null,
      user: finalDonorName,
      mobile: finalDonorPhone || '',
      email: finalDonorEmail || '',
      donorType: resolvedDonorType,
      recipient: `Daan: ${fundCategory}`,
      recipientType: 'Daan Seva',
      ngoId: resolvedNgoId,
      fundCategory,
      paymentMethod: paymentMethod || 'UPI',
      amount: totalAmount,
      status: 'Success',
      date: new Date(),
      item: `Dan: ${itemDesc.slice(0, 100)}`
    });
    await newTx.save();

    // Create Dan Donation Entry
    const danDonation = new DanDonation({
      donationId,
      donorId,
      donorName: finalDonorName,
      donorPhone: finalDonorPhone,
      donorEmail: finalDonorEmail,
      items: resolvedItems,
      totalAmount,
      frequency: frequency || 'One-Time',
      eventType: eventType || 'Others',
      eventName: eventName || '',
      eventDate: eventDate ? new Date(eventDate) : null,
      paymentMethod: paymentMethod || 'UPI',
      paymentStatus: 'Success',
      ngoId: resolvedNgoId,
      transactionId
    });
    await danDonation.save();

    try {
      const { createAndSendNotification } = require('../utils/notification');
      const { sendDonationReceiptEmail } = require('../utils/mailer');
      if (donorId) {
        await createAndSendNotification({
          userId: donorId,
          title: 'Donation Successful! 🎁',
          body: `Thank you ${finalDonorName}! Your donation of ₹${totalAmount} has been processed successfully.`,
          type: 'donation',
          screen: 'my_donations',
          dataId: String(danDonation._id),
          emailData: {
            donationCategory: 'Daan',
            amount: totalAmount,
            targetTitle: itemDesc,
            transactionId,
            receiptNo: donationId,
            donorName: finalDonorName,
            donorEmail: finalDonorEmail,
            panNumber: userPan,
            date: new Date()
          }
        });
      } else if (finalDonorEmail) {
        await sendDonationReceiptEmail(finalDonorEmail, finalDonorName, totalAmount, itemDesc, transactionId, {
          donationCategory: 'Daan',
          receiptNo: donationId,
          panNumber: userPan,
          date: new Date()
        });
      }
    } catch (notifErr) {
      console.error('Dan donation notification error:', notifErr.message);
    }

    res.json({
      status: true,
      message: 'Donation completed successfully!',
      data: danDonation
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// List all donations
router.get('/donations', requireNGOOrAdmin, async (req, res) => {
  try {
    let filter = {};
    if (req.user.role === 'ngo') {
      const ngo = await NGO.findOne({ $or: [{ phone: req.user.phone }, { email: req.user.email }] });
      if (!ngo) {
        return res.status(404).json({ status: false, message: 'NGO profile not found' });
      }
      filter.ngoId = ngo._id;
    }
    const donations = await DanDonation.find(filter)
      .populate('ngoId', 'name logo')
      .populate({
        path: 'items.itemId',
        select: 'name subcategoryId',
        populate: {
          path: 'subcategoryId',
          select: 'name categoryId',
          populate: { path: 'categoryId', select: 'name' }
        }
      })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ status: true, data: donations });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// ----------------------------------------------------
// 5. Cart APIs
// ----------------------------------------------------

const requireAuth = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ status: false, message: 'Access denied. Authentication token required.' });
  }
  next();
};

// Get saved cart
router.get('/cart', requireAuth, async (req, res) => {
  try {
    let cart = await DanCart.findOne({ userId: req.user.id })
      .populate({
        path: 'items.itemId',
        populate: {
          path: 'subcategoryId',
          select: 'name categoryId',
          populate: { path: 'categoryId', select: 'name' }
        }
      });
    if (!cart) {
      cart = new DanCart({ userId: req.user.id, items: [] });
      await cart.save();
    }
    res.json({ status: true, data: cart });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Save / Update Cart Items
router.post('/cart', requireAuth, async (req, res) => {
  try {
    const { items } = req.body;
    if (!items || !Array.isArray(items)) {
      return res.status(400).json({ status: false, message: 'Items array is required' });
    }

    for (const item of items) {
      if (!item.itemId || item.quantity === undefined || Number(item.quantity) <= 0) {
        return res.status(400).json({ status: false, message: 'Valid itemId and quantity are required for each item' });
      }
      const dbItem = await DanItem.findById(item.itemId);
      if (!dbItem) {
        return res.status(404).json({ status: false, message: `Dan Item not found: ${item.itemId}` });
      }
    }

    let cart = await DanCart.findOne({ userId: req.user.id });
    if (!cart) {
      cart = new DanCart({ userId: req.user.id });
    }
    cart.items = items.map(item => ({
      itemId: item.itemId,
      quantity: Number(item.quantity)
    }));
    await cart.save();

    const populated = await DanCart.findById(cart._id).populate({
      path: 'items.itemId',
      populate: {
        path: 'subcategoryId',
        select: 'name categoryId',
        populate: { path: 'categoryId', select: 'name' }
      }
    });

    res.json({ status: true, message: 'Cart items updated successfully', data: populated });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Update Cart Event details & frequency
router.put('/cart/event', requireAuth, async (req, res) => {
  try {
    const { frequency, eventType, eventName, eventDate } = req.body;
    
    if (frequency && !['One-Time', 'Monthly'].includes(frequency)) {
      return res.status(400).json({ status: false, message: 'Invalid frequency. Must be One-Time or Monthly.' });
    }

    const validEventTypes = ['Others', 'Birthday', 'Anniversary', 'Occasion', 'In Memory', 'Festival', 'Shradh / Punya Tithi', 'Shradh/Punya Tithi'];
    if (eventType && !validEventTypes.includes(eventType)) {
      return res.status(400).json({ status: false, message: `Invalid eventType. Must be one of: ${validEventTypes.join(', ')}` });
    }

    let cart = await DanCart.findOne({ userId: req.user.id });
    if (!cart) {
      cart = new DanCart({ userId: req.user.id });
    }

    if (frequency !== undefined) cart.frequency = frequency;
    if (eventType !== undefined) cart.eventType = eventType;
    if (eventName !== undefined) cart.eventName = eventName;
    if (eventDate !== undefined) cart.eventDate = eventDate ? new Date(eventDate) : null;

    await cart.save();

    res.json({ status: true, message: 'Cart event details updated successfully', data: cart });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

// Clear Cart
router.delete('/cart', requireAuth, async (req, res) => {
  try {
    let cart = await DanCart.findOne({ userId: req.user.id });
    if (cart) {
      cart.items = [];
      cart.frequency = 'One-Time';
      cart.eventType = 'Others';
      cart.eventName = '';
      cart.eventDate = null;
      await cart.save();
    }
    res.json({ status: true, message: 'Cart cleared successfully', data: cart });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.post('/cart/checkout', requireAuth, async (req, res) => {
  try {
    const { paymentMethod, ngoId } = req.body;

    const cart = await DanCart.findOne({ userId: req.user.id });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ status: false, message: 'Cart is empty. Cannot checkout.' });
    }

    let totalAmount = 0;
    const resolvedItems = [];
    let primaryNgoId = null;

    for (const itemInput of cart.items) {
      const dbItem = await DanItem.findById(itemInput.itemId);
      if (!dbItem) {
        return res.status(404).json({ status: false, message: `Dan Item not found in cart: ${itemInput.itemId}` });
      }

      if (dbItem.ngoId) {
        primaryNgoId = dbItem.ngoId;
      }

      const subtotal = dbItem.price * itemInput.quantity;
      totalAmount += subtotal;

      resolvedItems.push({
        itemId: dbItem._id,
        name: dbItem.name,
        price: dbItem.price,
        quantity: itemInput.quantity,
        subtotal
      });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ status: false, message: 'User profile not found' });
    }

    if (paymentMethod === 'Wallet') {
      if ((user.walletBalance || 0) < totalAmount) {
        return res.status(400).json({ status: false, message: 'Insufficient wallet balance. Please top up.' });
      }
      user.walletBalance -= totalAmount;
      await user.save();
    }

    const ts = Date.now().toString();
    const donationId = `DON-${ts.slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
    const transactionId = `TXN-${ts.slice(-6)}${Math.floor(10 + Math.random() * 89)}`;

    // Derive fund category from first item's subcategory chain
    let cartFundCategory = 'Daan';
    if (resolvedItems.length > 0) {
      const firstCartItem = await DanItem.findById(resolvedItems[0].itemId).populate({
        path: 'subcategoryId',
        populate: { path: 'categoryId', select: 'name' }
      });
      if (firstCartItem?.subcategoryId?.categoryId?.name) {
        cartFundCategory = firstCartItem.subcategoryId.categoryId.name;
      }
    }

    const resolvedCartNgoId = ngoId || primaryNgoId || null;
    const itemDesc = resolvedItems.map(item => `${item.name} (x${item.quantity})`).join(', ');
    const newTx = new Transaction({
      transactionId,
      userId: user._id,
      type: 'Donation',
      user: user.organizationName || user.name || user.phone,
      mobile: user.phone || '',
      email: user.email || '',
      donorType: user.role === 'corporate' ? 'Corporate' : (user.role === 'ngo' ? 'NGO' : 'Individual'),
      recipient: `Daan: ${cartFundCategory}`,
      recipientType: 'Daan Seva',
      ngoId: resolvedCartNgoId,
      fundCategory: cartFundCategory,
      paymentMethod: paymentMethod || 'UPI',
      amount: totalAmount,
      status: 'Success',
      date: new Date(),
      item: `Dan: ${itemDesc.slice(0, 100)}`
    });
    await newTx.save();

    const danDonation = new DanDonation({
      donationId,
      donorId: user._id,
      donorName: user.organizationName || user.name || 'Anonymous Donor',
      donorPhone: user.phone || '',
      donorEmail: user.email || '',
      items: resolvedItems,
      totalAmount,
      frequency: cart.frequency || 'One-Time',
      eventType: cart.eventType || 'Others',
      eventName: cart.eventName || '',
      eventDate: cart.eventDate,
      paymentMethod: paymentMethod || 'UPI',
      paymentStatus: 'Success',
      ngoId: resolvedCartNgoId,
      transactionId
    });
    await danDonation.save();

    cart.items = [];
    cart.frequency = 'One-Time';
    cart.eventType = 'Others';
    cart.eventName = '';
    cart.eventDate = null;
    await cart.save();

    try {
      const { createAndSendNotification } = require('../utils/notification');
      await createAndSendNotification({
        userId: user._id,
        title: 'Donation Successful! 🎁',
        body: `Thank you ${user.name || 'Donor'}! Your cart donation of ₹${totalAmount} has been processed successfully.`,
        type: 'donation',
        screen: 'my_donations',
        dataId: String(danDonation._id),
        emailData: {
          donationCategory: 'Daan',
          amount: totalAmount,
          targetTitle: itemDesc,
          transactionId,
          receiptNo: donationId,
          donorName: user.organizationName || user.name,
          donorEmail: user.email || '',
          panNumber: user.panNumber || '',
          date: new Date()
        }
      });
    } catch (notifErr) {
      console.error('Cart donation notification error:', notifErr.message);
    }

    res.json({
      status: true,
      message: 'Donation completed successfully from cart!',
      data: danDonation
    });
  } catch (err) {
    res.status(500).json({ status: false, message: err.message });
  }
});

router.invalidateDanCache = invalidateDanCache;
module.exports = router;
