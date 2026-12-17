const express = require('express');
const router = express.Router();

const profileRouter = require('./profile');
const walletRouter = require('./wallet');
const donationsRouter = require('./donations');
const campaignsRouter = require('./campaigns');
const socialRouter = require('./social');
const helpRouter = require('./help');
const referralsRouter = require('./referrals');
const studentLmsRouter = require('./studentLms');

router.use('/', profileRouter);
router.use('/', walletRouter);
router.use('/', donationsRouter);
router.use('/', campaignsRouter);
router.use('/', socialRouter);
router.use('/', helpRouter);
router.use('/', referralsRouter);
router.use('/', studentLmsRouter);

module.exports = router;
