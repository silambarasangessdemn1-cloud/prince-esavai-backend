import express from 'express';
import {
  getWalletBalance,
  getWalletTransactions,
  createTopupOrder,
  verifyTopupOrder,
  debitWalletForService,
  refundFailedDebit,
  handleCashfreeWebhook,
  getAdminWalletOverview,
  getAdminWalletTransactions,
  getAdminUsersRecharges,
  adminAdjustWallet,
} from '../controllers/walletController.js';
import { protect } from '../middleware/authMiddleware.js';

const router = express.Router();

// Webhook endpoint (must accept raw requests from Cashfree)
router.post('/webhook', handleCashfreeWebhook);

// Customer wallet endpoints (protected)
router.get('/balance', protect, getWalletBalance);
router.get('/transactions', protect, getWalletTransactions);
router.post('/topup/create-order', protect, createTopupOrder);
router.post('/topup/verify', protect, verifyTopupOrder);
router.post('/debit', protect, debitWalletForService);
router.post('/refund', protect, refundFailedDebit);

// Admin wallet oversight endpoints (protected)
router.get('/admin/overview', protect, getAdminWalletOverview);
router.get('/admin/transactions', protect, getAdminWalletTransactions);
router.get('/admin/users-recharges', protect, getAdminUsersRecharges);
router.post('/admin/adjust', protect, adminAdjustWallet);

export default router;
