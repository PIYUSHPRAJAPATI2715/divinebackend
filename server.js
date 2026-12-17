const express = require('express');
const cors = require('cors');
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const { connectDB } = require('./db');
const authMiddleware = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 5001;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
const uploadStaticHeaders = (res, filePath) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (String(filePath || '').toLowerCase().endsWith('.pdf')) {
    res.setHeader('Content-Disposition', 'inline');
  }
};
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), { setHeaders: uploadStaticHeaders }));
app.use('/api/uploads', express.static(path.join(__dirname, 'uploads'), { setHeaders: uploadStaticHeaders }));

// Public Postman collection file endpoint for 1-click URL import
app.get('/postman_collection.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'postman_collection.json'));
});
app.get('/api/postman_collection.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'postman_collection.json'));
});

// Configure Multer for Multipart File Uploads (Supports PDF, Docs, Images, Videos)
const multer = require('multer');
const { getBaseUrl, saveBase64Media, ensurePermanentDocUrl } = require('./utils/uploadHelper');

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    let ext = path.extname(file.originalname || '');
    if (!ext) {
      const mime = (file.mimetype || '').toLowerCase();
      if (mime.includes('pdf')) ext = '.pdf';
      else if (mime.includes('png')) ext = '.png';
      else if (mime.includes('jpeg') || mime.includes('jpg')) ext = '.jpg';
      else if (mime.includes('webp')) ext = '.webp';
      else if (mime.includes('mp4')) ext = '.mp4';
      else if (mime.includes('quicktime') || mime.includes('mov')) ext = '.mov';
      else if (mime.includes('word') || mime.includes('doc')) ext = '.docx';
      else ext = '.pdf';
    }
    const isDoc = (file.mimetype || '').toLowerCase().includes('pdf') || ext.toLowerCase() === '.pdf';
    const isVid = (file.mimetype || '').toLowerCase().includes('video') || ['.mp4', '.mov', '.webm'].includes(ext.toLowerCase());
    const prefix = isDoc ? 'doc' : (isVid ? 'vid' : 'file');
    cb(null, `${prefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB file limit
});

// Universal File Upload Handler: Handles Multipart/form-data, Base64 JSON, and Remote URLs (tmpfiles.org)
const handleUnifiedUpload = async (req, res) => {
  try {
    const baseUrl = getBaseUrl(req);

    // 1. Check if multipart file is uploaded (req.file or req.files)
    let uploadedFile = req.file;
    if (!uploadedFile && req.files) {
      if (Array.isArray(req.files) && req.files.length > 0) {
        uploadedFile = req.files[0];
      } else if (typeof req.files === 'object') {
        const firstKey = Object.keys(req.files)[0];
        if (firstKey && Array.isArray(req.files[firstKey]) && req.files[firstKey].length > 0) {
          uploadedFile = req.files[firstKey][0];
        }
      }
    }

    if (uploadedFile) {
      const fileUrl = `${baseUrl}/uploads/${uploadedFile.filename}`;
      const apiFileUrl = `${baseUrl}/api/uploads/${uploadedFile.filename}`;
      return res.json({
        status: true,
        url: fileUrl,
        fileUrl,
        apiUrl: apiFileUrl,
        documentUrl: fileUrl,
        imageUrl: fileUrl,
        videoUrl: fileUrl,
        filename: uploadedFile.filename,
        originalName: uploadedFile.originalname,
        size: uploadedFile.size,
        mimetype: uploadedFile.mimetype
      });
    }

    // 2. Check if a remote URL (like tmpfiles.org) or Base64 is sent in JSON body
    const { image, video, file, media, document, pdf, url } = req.body || {};
    const rawInput = url || file || document || pdf || image || video || media;

    if (!rawInput) {
      return res.status(400).json({
        status: false,
        message: 'No file uploaded or data provided. Send a multipart file (file/document/pdf/image) or JSON base64 string/url.'
      });
    }

    // If it's a URL
    if (typeof rawInput === 'string' && (rawInput.startsWith('http://') || rawInput.startsWith('https://'))) {
      const permanentUrl = await ensurePermanentDocUrl(rawInput, req);
      const filename = path.basename(permanentUrl.split('?')[0]);
      return res.json({
        status: true,
        url: permanentUrl,
        fileUrl: permanentUrl,
        documentUrl: permanentUrl,
        imageUrl: permanentUrl,
        videoUrl: permanentUrl,
        filename
      });
    }

    // If it's Base64
    const isDoc = (typeof rawInput === 'string' && (rawInput.includes('application/pdf') || rawInput.startsWith('JVBERi'))) || Boolean(pdf) || Boolean(document);
    const isVid = Boolean(video) || (typeof rawInput === 'string' && (rawInput.includes('video/') || rawInput.startsWith('data:video/')));
    const prefix = isDoc ? 'doc' : (isVid ? 'vid' : 'img');

    const permanentUrl = saveBase64Media(rawInput, req, prefix);
    if (!permanentUrl) {
      return res.status(400).json({ status: false, message: 'Invalid file or media payload' });
    }

    const filename = path.basename(permanentUrl.split('?')[0]);
    return res.json({
      status: true,
      url: permanentUrl,
      fileUrl: permanentUrl,
      documentUrl: permanentUrl,
      imageUrl: permanentUrl,
      videoUrl: permanentUrl,
      filename
    });
  } catch (err) {
    console.error('handleUnifiedUpload error:', err.message);
    res.status(500).json({ status: false, message: err.message });
  }
};

// Universal Upload Routes (Supports Multipart & JSON, alias endpoints for Flutter)
app.post('/api/upload', upload.any(), handleUnifiedUpload);
app.post('/api/upload/file', upload.any(), handleUnifiedUpload);
app.post('/api/upload/pdf', upload.any(), handleUnifiedUpload);
app.post('/api/upload/doc', upload.any(), handleUnifiedUpload);
app.post('/api/upload/document', upload.any(), handleUnifiedUpload);
app.post('/api/donor/upload', upload.any(), handleUnifiedUpload);
app.post('/api/ngo/upload', upload.any(), handleUnifiedUpload);

// Proxy & Resiliency Endpoint for viewing/downloading documents
app.get('/api/proxy-doc', async (req, res) => {
  try {
    const rawUrl = req.query.url;
    if (!rawUrl) return res.status(400).send('Missing url parameter');
    const permanent = await ensurePermanentDocUrl(rawUrl, req);
    if (permanent && permanent.includes('/uploads/')) {
      const relPath = permanent.split('/uploads/')[1];
      const localFile = path.join(uploadsDir, relPath);
      if (fs.existsSync(localFile)) {
        return res.sendFile(localFile);
      }
    }
    res.redirect(permanent || rawUrl);
  } catch (e) {
    res.status(500).send(e.message);
  }
});


// Routes
const campaignRoutes = require('./routes/campaigns');
const teacherRoutes = require('./routes/teachers');
const courseRoutes = require('./routes/courses');
const ngoRoutes = require('./routes/ngos');
const adminDonorRoutes = require('./routes/admin/donors');
const authRoutes = require('./routes/auth');
const homeRoutes = require('./routes/home');
const campaignCategoryRoutes = require('./routes/campaignCategories');
const studentRoutes = require('./routes/students');
const transactionRoutes = require('./routes/transactions');
const reviewRoutes = require('./routes/reviews');
const adminReviewRoutes = require('./routes/admin/reviews');
const postRoutes = require('./routes/posts');
const categoryRoutes = require('./routes/categories');
const bannerRoutes = require('./routes/banners');
const newsRoutes = require('./routes/news');
const seminarRoutes = require('./routes/seminars');
const referralRoutes = require('./routes/referrals');

// Public Routes
app.use('/api/auth', authRoutes);
app.use('/api/home', homeRoutes);
app.use('/api/campaign-categories', campaignCategoryRoutes);
app.use('/api/dan', require('./routes/dan'));

// Partner Portal Routes (Protected by JWT Auth)
const ngoPortalRoutes = require('./routes/ngo');
const teacherPortalRoutes = require('./routes/teacher');
const donorPortalRoutes = require('./routes/donor');
const adminDonorPortalRoutes = require('./routes/admin/donor');

app.use('/api/ngo', authMiddleware, ngoPortalRoutes);
app.use('/api/teacher', authMiddleware, teacherPortalRoutes);
app.use('/api/admin/donor-help', authMiddleware, adminDonorPortalRoutes);
app.use('/api/admin/donor', authMiddleware, adminDonorPortalRoutes);

// System Seeding Route
const { seedDatabase } = require('./seeder');
app.post('/api/system/seed', async (req, res) => {
  try {
    await seedDatabase();
    res.json({ status: true, message: 'Database successfully seeded with dynamic homepage elements!' });
  } catch (err) {
    res.status(500).json({ status: false, message: 'Seeding failed: ' + err.message });
  }
});

// GET seeding endpoint for easy execution via browser
app.get('/api/system/seed', async (req, res) => {
  try {
    await seedDatabase();
    res.send('<h1>Database seeded successfully!</h1><p>You can now test the Daan/Dan flow APIs and interfaces.</p><p><a href="/">Go to Home</a></p>');
  } catch (err) {
    res.status(500).send('<h1>Seeding failed</h1><p>' + err.message + '</p>');
  }
});

// Postman collection file serve route
app.get('/postman_collection.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'postman_collection.json'));
});

// Root route welcome/health check landing dashboard page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

// Admin Routes (Prefixed with /api/admin)
app.use('/api/admin/campaigns', authMiddleware, campaignRoutes);
app.use('/api/admin/teachers', authMiddleware, teacherRoutes);
app.use('/api/admin/courses', authMiddleware, courseRoutes);
app.use('/api/admin/ngos', authMiddleware, ngoRoutes);
app.use('/api/admin/donors', authMiddleware, adminDonorRoutes);
app.use('/api/admin/students', authMiddleware, studentRoutes);
app.use('/api/admin/transactions', authMiddleware, transactionRoutes);
app.use('/api/admin/reviews', authMiddleware, adminReviewRoutes);
app.use('/api/admin/posts', authMiddleware, postRoutes);
app.use('/api/admin/categories', authMiddleware, categoryRoutes);
app.use('/api/admin/banners', bannerRoutes);
app.use('/api/banners', bannerRoutes);

// Banner Support Plans, Purchases & Banner Approval Requests
const bannerSupportRoutes = require('./routes/bannerSupport');
const adminBannerSupportRoutes = require('./routes/admin/bannerSupport');
app.use('/api/banner-support', authMiddleware, bannerSupportRoutes);
app.use('/api/donor/banner-support', authMiddleware, bannerSupportRoutes);
app.use('/api/ngo/banner-support', authMiddleware, bannerSupportRoutes);
app.use('/api/admin/banner-support', authMiddleware, adminBannerSupportRoutes);

// Withdrawal Requests, NGO Fund Summary & Bank Account Management
const withdrawalRoutes = require('./routes/withdrawals');
const adminWithdrawalRoutes = require('./routes/admin/withdrawals');
app.use('/api/withdrawals', authMiddleware, withdrawalRoutes);
app.use('/api/ngo/withdrawals', authMiddleware, withdrawalRoutes);
app.use('/api/donor/withdrawals', authMiddleware, withdrawalRoutes);
app.use('/api/admin/withdrawals', authMiddleware, adminWithdrawalRoutes);
app.use('/api/admin/news', authMiddleware, newsRoutes);
app.use('/api/news', require('./routes/admin/news'));
app.use('/api/donor/news', require('./routes/admin/news'));
app.use('/api/admin/seminars', authMiddleware, seminarRoutes);
app.use('/api/admin/referrals', authMiddleware, referralRoutes);
app.use('/api/admin/campaign-categories', authMiddleware, campaignCategoryRoutes);
app.use('/api/admin/wallet-settings', authMiddleware, require('./routes/admin/walletSettings'));
app.use('/api/wallet-settings', require('./routes/admin/walletSettings'));
app.use('/api/admin/master-settings', require('./routes/admin/masterSettings'));
app.use('/api/master-settings', require('./routes/admin/masterSettings'));
app.use('/api/admin/mis', authMiddleware, require('./routes/admin/mis'));
app.use('/api/mis', authMiddleware, require('./routes/admin/mis'));

// Thank You Mailer & Daan Receipt Templates (Point 12)
app.use('/api/admin/email-templates', authMiddleware, require('./routes/admin/emailTemplates'));
app.use('/api/email-templates', authMiddleware, require('./routes/admin/emailTemplates'));

// Content & Support Management (Point 23 + App Integration)
const publicSupportRoutes = require('./routes/support');
const publicContentRoutes = require('./routes/content');
app.use('/api/admin/content', authMiddleware, require('./routes/admin/content'));
app.use('/api/content', publicContentRoutes);
app.use('/api/support', publicSupportRoutes);
app.use('/api/donor/support', publicSupportRoutes);
app.use('/api/ngo/support', publicSupportRoutes);
app.get('/api/faqs', publicSupportRoutes.handleGetFaqs);
app.get('/api/donor/faqs', publicSupportRoutes.handleGetFaqs);
app.get('/api/ngo/faqs', publicSupportRoutes.handleGetFaqs);
app.get('/api/donor/support-info', publicSupportRoutes.handleGetSupportInfo);
app.get('/api/ngo/support-info', publicSupportRoutes.handleGetSupportInfo);

// Device Push Token & Test Notification Routes (FCM / APNs)
app.use('/api/device-token', authRoutes);
app.use('/api/fcm-token', authRoutes);
app.post('/api/test-notification', authRoutes.handleTestNotification);
app.post('/api/admin/send-notification', authRoutes.handleTestNotification);

const donorCampaignsRoutes = require('./routes/donor/campaigns');
const donorReferralsRoutes = require('./routes/donor/referrals');
const donorProfileRoutes = require('./routes/donor/profile');

// Primary App Specific Overrides
app.use('/api/user', authMiddleware, donorProfileRoutes);
app.use('/api/profile', authMiddleware, donorProfileRoutes);

app.get('/api/campaigns/my', authMiddleware, donorCampaignsRoutes.handleMyCampaigns);
app.get('/api/campaigns/user', authMiddleware, donorCampaignsRoutes.handleMyCampaigns);
app.get('/api/donor/my-campaigns', authMiddleware, donorCampaignsRoutes.handleMyCampaigns);
app.get('/api/donor/campaigns/my', authMiddleware, donorCampaignsRoutes.handleMyCampaigns);
app.get('/api/my-campaigns', authMiddleware, donorCampaignsRoutes.handleMyCampaigns);

// Campaign Deactivation & Activation Endpoints
app.put('/api/donor/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);
app.post('/api/donor/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);
app.patch('/api/donor/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);
app.put('/api/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);
app.post('/api/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);
app.patch('/api/campaigns/:id/deactivate', authMiddleware, donorCampaignsRoutes.handleDeactivateCampaign);

app.put('/api/donor/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);
app.post('/api/donor/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);
app.patch('/api/donor/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);
app.put('/api/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);
app.post('/api/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);
app.patch('/api/campaigns/:id/activate', authMiddleware, donorCampaignsRoutes.handleActivateCampaign);

app.get('/api/campaigns/:id/reviews', donorCampaignsRoutes.handleGetCampaignReviews);
app.post('/api/campaigns/:id/reviews', authMiddleware, donorCampaignsRoutes.handlePostCampaignReview);
app.get('/api/donor/campaigns/:id/reviews', donorCampaignsRoutes.handleGetCampaignReviews);
app.post('/api/donor/campaigns/:id/reviews', authMiddleware, donorCampaignsRoutes.handlePostCampaignReview);

app.get('/api/donor/donation-history', authMiddleware, donorProfileRoutes.handleDonationHistory);
app.get('/api/donor/donations', authMiddleware, donorProfileRoutes.handleDonationHistory);
app.get('/api/donor/history', authMiddleware, donorProfileRoutes.handleDonationHistory);
app.get('/api/donors/donation-history', authMiddleware, donorProfileRoutes.handleDonationHistory);
app.get('/api/dan/my-donations', authMiddleware, donorProfileRoutes.handleDonationHistory);

// Direct Payment Gateway Donation Endpoints (Campaign, NGO & Daan)
const { handleGatewayDonation } = require('./routes/donor/donations');
app.post('/api/donations/gateway', handleGatewayDonation);
app.post('/api/donations/donate', handleGatewayDonation);
app.post('/api/donate', handleGatewayDonation);

app.get('/api/donor/referrals/stats', authMiddleware, donorReferralsRoutes.handleReferralStats);
app.get('/api/donor/referrals', authMiddleware, donorReferralsRoutes.handleReferralStats);
app.get('/api/referrals/stats', authMiddleware, donorReferralsRoutes.handleReferralStats);
app.get('/api/referrals/my', authMiddleware, donorReferralsRoutes.handleReferralStats);

// Secured Legacy Routes (Without /api/admin prefix, for compatibility)
app.use('/api/campaigns', authMiddleware, campaignRoutes);
app.use('/api/teachers', authMiddleware, teacherRoutes);
app.use('/api/courses', authMiddleware, courseRoutes);
app.use('/api/ngos', authMiddleware, ngoRoutes);
app.use('/api/donor', authMiddleware, donorPortalRoutes);
app.use('/api/donors', authMiddleware, donorPortalRoutes);
app.use('/api/students', authMiddleware, studentRoutes);
app.use('/api/transactions', authMiddleware, transactionRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/posts', authMiddleware, postRoutes);
app.use('/api/categories', authMiddleware, categoryRoutes);
app.use('/api/news', authMiddleware, newsRoutes);
app.use('/api/seminars', authMiddleware, seminarRoutes);
app.use('/api/referrals', authMiddleware, referralRoutes);

// Fundraiser Category APIs
app.use('/api/donor/campaign-categories', authMiddleware, campaignCategoryRoutes);
app.use('/api/campaign-categories', authMiddleware, campaignCategoryRoutes);
app.use('/api/fundraiser-categories', authMiddleware, campaignCategoryRoutes);

// Social & Followers/Following APIs
const socialRoutes = require('./routes/donor/social');
app.use('/api/social', authMiddleware, socialRoutes);
app.use('/api/discover', authMiddleware, socialRoutes);
app.get('/api/followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/donor/followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/donor/following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/my-followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/my-following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/user/following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/user/followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/profile/following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/profile/followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/ngo/following', authMiddleware, socialRoutes.handleFollowing);
app.get('/api/ngo/followers', authMiddleware, socialRoutes.handleFollowers);
app.get('/api/follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/social/follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/donor/follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/ngo/follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/profile/follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/my-follows', authMiddleware, socialRoutes.handleFollows);
app.get('/api/user/follows', authMiddleware, socialRoutes.handleFollows);
app.use('/api/follow', authMiddleware, socialRoutes);

// MongoDB Connection and Server Start
connectDB()
.then(() => {
  app.listen(PORT, () => {
    console.log(`Server is running on port: ${PORT}`);
  });
})
.catch((err) => {
  console.error('Error initializing application: ', err.message);
});

module.exports = app;
