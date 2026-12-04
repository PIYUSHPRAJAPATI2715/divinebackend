const BannerSupportPlan = require('../models/BannerSupportPlan');
const BannerSupportSubscription = require('../models/BannerSupportSubscription');
const BannerRequest = require('../models/BannerRequest');
const Banner = require('../models/Banner');

const APP_BANNER_LOCATIONS = [
  {
    id: 'home_top',
    label: 'Home Screen (Top Banner)',
    name: 'Home Screen (Top Banner)',
    page: 'Home Page',
    position: 'Top',
    screen: 'home',
    description: 'Featured hero banner at the top of the Home screen',
    aliases: ['home', 'home_top', 'home_screen', 'home_screen_top', 'home_screen_(top_banner)']
  },
  {
    id: 'campaigns_page',
    label: 'Campaigns Page',
    name: 'Campaigns Page',
    page: 'Campaigns Page',
    position: 'Top',
    screen: 'campaigns',
    description: 'Banner displayed at the top of the Campaigns listing screen',
    aliases: ['campaigns_page', 'campaigns', 'campaign_list_top', 'campaign_list']
  },
  {
    id: 'fundraisers_page',
    label: 'Fundraisers Page',
    name: 'Fundraisers Page',
    page: 'Fundraisers Page',
    position: 'Top',
    screen: 'fundraisers',
    description: 'Banner displayed on the Fundraisers / Donate home screen',
    aliases: ['fundraisers_page', 'fundraisers', 'donate_home_top', 'donate']
  },
  {
    id: 'ngos_page',
    label: 'NGOs Page',
    name: 'NGOs Page',
    page: 'NGOs Page',
    position: 'Top',
    screen: 'ngos',
    description: 'Banner displayed on the NGOs directory / Following NGOs screen',
    aliases: ['ngos_page', 'ngos', 'following_list_top', 'following']
  },
  {
    id: 'discover_page',
    label: 'Discover Page',
    name: 'Discover Page',
    page: 'Discover Page',
    position: 'Top',
    screen: 'discover',
    description: 'Banner displayed on the Discover / Daan Categories screen',
    aliases: ['discover_page', 'discover', 'daan_category_top', 'daan_category']
  },
  {
    id: 'profile_page',
    label: 'Profile Page',
    name: 'Profile Page',
    page: 'Profile Page',
    position: 'Top',
    screen: 'profile',
    description: 'Banner displayed on the Profile screen',
    aliases: ['profile_page', 'profile']
  }
];

const ROLE_HERO_CONFIG = {
  donor: {
    roleKey: 'individual',
    roleLabel: 'Individual',
    heroTitle: 'Support our NGO and promote your campaign',
    heroSubtitle: 'Contribute to our NGO and get your campaign featured on our app.'
  },
  ngo: {
    roleKey: 'ngo',
    roleLabel: 'NGO / Organization',
    heroTitle: 'Promote your NGO, campaigns or initiatives',
    heroSubtitle: 'Support our NGO and showcase your organization, campaigns or social initiatives.'
  },
  corporate: {
    roleKey: 'corporate',
    roleLabel: 'Corporate',
    heroTitle: 'Support social causes and promote your CSR initiative',
    heroSubtitle: 'Partner with our NGO, contribute to social impact and showcase your CSR initiatives.'
  }
};

function getRoleHeroConfig(role) {
  const clean = String(role || 'donor').toLowerCase().trim();
  if (clean === 'ngo') return ROLE_HERO_CONFIG.ngo;
  if (clean === 'corporate') return ROLE_HERO_CONFIG.corporate;
  return ROLE_HERO_CONFIG.donor;
}

function resolveAppBannerLocation(input) {
  if (!input) return APP_BANNER_LOCATIONS[0];
  const clean = String(input).toLowerCase().trim().replace(/[-\s]+/g, '_');
  const found = APP_BANNER_LOCATIONS.find(
    loc => loc.id === clean || loc.aliases.includes(clean) || loc.label.toLowerCase() === String(input).toLowerCase().trim()
  );
  return found || APP_BANNER_LOCATIONS[0];
}

function formatDateDDMMMYYYY(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = String(d.getDate()).padStart(2, '0');
  const mon = months[d.getMonth()];
  const yr = d.getFullYear();
  return `${day} ${mon} ${yr}`;
}

function formatDateRange(startDate, endDate) {
  if (!startDate || !endDate) return '';
  const s = new Date(startDate);
  const e = new Date(endDate);
  if (isNaN(s.getTime()) || isNaN(e.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const sDay = String(s.getDate()).padStart(2, '0');
  const sMon = months[s.getMonth()];
  const eDay = String(e.getDate()).padStart(2, '0');
  const eMon = months[e.getMonth()];
  const eYr = e.getFullYear();
  if (s.getFullYear() === eYr) {
    return `${sDay} ${sMon} - ${eDay} ${eMon} ${eYr}`;
  }
  return `${sDay} ${sMon} ${s.getFullYear()} - ${eDay} ${eMon} ${eYr}`;
}

async function ensureDefaultSupportPlans() {
  const count = await BannerSupportPlan.countDocuments();
  if (count > 0) return;

  const defaults = [
    {
      planId: 'PLAN-BASIC',
      name: 'Basic Support',
      slug: 'basic',
      amount: 5000,
      durationDays: 15,
      bannerRequestLimit: 1,
      iconType: 'megaphone',
      accentColor: '#7C3AED',
      description: '15 Days visibility with 1 Banner Request slot across app screens.',
      displayOrder: 1,
      isActive: true
    },
    {
      planId: 'PLAN-STANDARD',
      name: 'Standard Support',
      slug: 'standard',
      amount: 8000,
      durationDays: 30,
      bannerRequestLimit: 2,
      iconType: 'crown',
      accentColor: '#F59E0B',
      description: '30 Days visibility with 2 Banner Request slots across app screens.',
      displayOrder: 2,
      isActive: true
    },
    {
      planId: 'PLAN-PREMIUM',
      name: 'Premium Support',
      slug: 'premium',
      amount: 15000,
      durationDays: 60,
      bannerRequestLimit: 3,
      iconType: 'diamond',
      accentColor: '#6D28D9',
      description: '60 Days visibility with 3 Banner Request slots for maximum reach.',
      displayOrder: 3,
      isActive: true
    }
  ];

  await BannerSupportPlan.insertMany(defaults);
}

function computeSubscriptionStatus(sub, now = new Date()) {
  if (sub.status === 'Cancelled' || sub.paymentStatus === 'Refunded') return 'Cancelled';
  const start = new Date(sub.startDate);
  const end = new Date(sub.endDate);
  if (now < start) return 'Upcoming';
  if (now > end) return 'Expired';
  return 'Active';
}

async function syncSubscriptionsAndRequests(filter = {}) {
  const now = new Date();
  const subs = await BannerSupportSubscription.find(filter);
  const subUpdates = [];
  for (const sub of subs) {
    const computed = computeSubscriptionStatus(sub, now);
    if (sub.status !== computed) {
      sub.status = computed;
      subUpdates.push(sub.save());
    }
  }
  if (subUpdates.length > 0) await Promise.all(subUpdates);

  // Sync expired live requests & linked Banner slots
  const expiredFilter = { status: 'Live', endDate: { $lt: now } };
  if (filter.userId) expiredFilter.userId = filter.userId;
  const expiredReqs = await BannerRequest.find(expiredFilter);
  for (const reqDoc of expiredReqs) {
    reqDoc.status = 'Expired';
    await reqDoc.save();
    if (reqDoc.liveBannerId) {
      await Banner.findByIdAndUpdate(reqDoc.liveBannerId, {
        status: 'Inactive',
        isSubscriptionActive: false
      });
    }
  }
}

function formatSubscription(sub) {
  const obj = sub.toObject ? sub.toObject() : { ...sub };
  const status = computeSubscriptionStatus(obj);
  const totalAllowed = Number(obj.totalRequestsAllowed) || 0;
  const used = Number(obj.usedRequests) || 0;
  const remaining = Math.max(0, totalAllowed - used);

  return {
    ...obj,
    status,
    bannerRequestLimit: totalAllowed,
    usedRequests: used,
    remainingRequests: remaining,
    requestsSummary: `${used} / ${totalAllowed}`,
    remainingSummary: `${remaining} of ${totalAllowed}`,
    validFromFormatted: formatDateDDMMMYYYY(obj.startDate),
    validTillFormatted: formatDateDDMMMYYYY(obj.endDate),
    validityRangeFormatted: formatDateRange(obj.startDate, obj.endDate),
    canCreateRequest: status !== 'Expired' && status !== 'Cancelled' && remaining > 0
  };
}

function formatBannerRequest(reqDoc) {
  const obj = reqDoc.toObject ? reqDoc.toObject() : { ...reqDoc };
  const loc = resolveAppBannerLocation(obj.location);
  const now = new Date();
  let effectiveStatus = obj.status || 'Pending Approval';
  if (effectiveStatus === 'Live' && obj.endDate && new Date(obj.endDate) < now) {
    effectiveStatus = 'Expired';
  }

  return {
    ...obj,
    status: effectiveStatus,
    location: loc.id,
    locationLabel: obj.locationLabel || loc.label,
    requestedAtFormatted: formatDateDDMMMYYYY(obj.createdAt),
    validFromFormatted: formatDateDDMMMYYYY(obj.startDate),
    validTillFormatted: formatDateDDMMMYYYY(obj.endDate),
    validityRangeFormatted: formatDateRange(obj.startDate, obj.endDate)
  };
}

module.exports = {
  APP_BANNER_LOCATIONS,
  ROLE_HERO_CONFIG,
  getRoleHeroConfig,
  resolveAppBannerLocation,
  formatDateDDMMMYYYY,
  formatDateRange,
  ensureDefaultSupportPlans,
  computeSubscriptionStatus,
  syncSubscriptionsAndRequests,
  formatSubscription,
  formatBannerRequest
};
