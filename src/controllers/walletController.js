import mongoose from 'mongoose';
import User from '../models/User.js';
import WalletTransaction from '../models/WalletTransaction.js';
import CashfreeOrder from '../models/CashfreeOrder.js';
import Payment from '../models/Payment.js';
import cashfreeService from '../services/cashfreeService.js';

const MIN_TOPUP = Number(process.env.MIN_WALLET_TOPUP) || 10;
const MAX_TOPUP = Number(process.env.MAX_WALLET_TOPUP) || 50000;

/**
 * Helper: Idempotently credit wallet after verified Cashfree payment
 */
async function executeIdempotentWalletCredit({
  orderId,
  cfPaymentId = '',
  paymentMethod = 'CASHFREE',
  rawWebhookData = null,
}) {
  // 1. Check order existence
  const cfOrder = await CashfreeOrder.findOne({ orderId });
  if (!cfOrder) {
    throw new Error(`Order ${orderId} not found in database`);
  }

  // Idempotency: Already credited
  if (cfOrder.walletCredited) {
    const user = await User.findById(cfOrder.userId);
    return {
      alreadyCredited: true,
      user,
      cfOrder,
      updatedBalance: user?.walletBalance || 0,
    };
  }

  // 2. Atomic findOneAndUpdate on CashfreeOrder to lock this credit attempt
  const lockedOrder = await CashfreeOrder.findOneAndUpdate(
    { orderId, walletCredited: false },
    {
      $set: {
        orderStatus: 'PAID',
        paymentStatus: 'SUCCESS',
        cfPaymentId: cfPaymentId || cfOrder.cfPaymentId,
        paymentMethod: paymentMethod || cfOrder.paymentMethod,
        webhookReceived: Boolean(rawWebhookData),
        ...(rawWebhookData ? { webhookData: rawWebhookData } : {}),
      },
    },
    { new: true }
  );

  if (!lockedOrder || lockedOrder.walletCredited) {
    // Another concurrent process or webhook already processed it
    const user = await User.findById(cfOrder.userId);
    return {
      alreadyCredited: true,
      user,
      cfOrder: lockedOrder,
      updatedBalance: user?.walletBalance || 0,
    };
  }

  // 3. Atomically credit User balance
  const userBefore = await User.findById(lockedOrder.userId);
  const previousBalance = userBefore ? userBefore.walletBalance : 0;
  const topupAmount = lockedOrder.orderAmount;

  const updatedUser = await User.findByIdAndUpdate(
    lockedOrder.userId,
    { $inc: { walletBalance: topupAmount } },
    { new: true, runValidators: true }
  );

  const updatedBalance = updatedUser.walletBalance;

  // 4. Mark order as credited
  lockedOrder.walletCredited = true;
  lockedOrder.creditedAt = new Date();
  await lockedOrder.save();

  // 5. Create immutable ledger record
  const transactionId = `WTX_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
  const ledgerEntry = await WalletTransaction.create({
    transactionId,
    userId: lockedOrder.userId,
    type: 'CREDIT',
    amount: topupAmount,
    previousBalance,
    updatedBalance,
    description: `Wallet Top-up via Cashfree (Order: ${orderId})`,
    cashfreeOrderId: orderId,
    paymentReferenceId: cfPaymentId || lockedOrder.cfOrderId,
    paymentMethod: paymentMethod || 'CASHFREE',
    status: 'SUCCESS',
    metadata: {
      orderId,
      cfPaymentId,
    },
  });

  return {
    alreadyCredited: false,
    user: updatedUser,
    cfOrder: lockedOrder,
    transaction: ledgerEntry,
    updatedBalance,
  };
}

/**
 * GET /api/wallet/balance
 * Returns the authenticated user's current wallet balance
 */
export const getWalletBalance = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId).select('walletBalance username phoneNumber');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.status(200).json({
      success: true,
      data: {
        walletBalance: user.walletBalance || 0,
        username: user.username,
        phoneNumber: user.phoneNumber,
        minTopup: MIN_TOPUP,
        maxTopup: MAX_TOPUP,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/wallet/transactions
 * Returns paginated transaction history for the current user
 */
export const getWalletTransactions = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { page = 1, limit = 20, type } = req.query;
    const query = { userId };
    if (type && type !== 'ALL') {
      query.type = type.toUpperCase();
    }

    const total = await WalletTransaction.countDocuments(query);
    const transactions = await WalletTransaction.find(query)
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit));

    return res.status(200).json({
      success: true,
      data: {
        transactions,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          pages: Math.ceil(total / Number(limit)) || 1,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/wallet/topup/create-order
 * Initiates a Cashfree Payment Gateway order for wallet top-up
 */
export const createTopupOrder = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { amount } = req.body;
    const numericAmount = Number(amount);

    if (isNaN(numericAmount) || numericAmount < MIN_TOPUP || numericAmount > MAX_TOPUP) {
      return res.status(400).json({
        success: false,
        message: `Top-up amount must be between ₹${MIN_TOPUP} and ₹${MAX_TOPUP}`,
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Generate unique order ID
    const uniqueSuffix = Date.now().toString(36) + Math.random().toString(36).substring(2, 6);
    const orderId = `CF_TOPUP_${uniqueSuffix}`.toUpperCase();

    // Call Cashfree PG to create order
    const cfResponse = await cashfreeService.createOrder({
      orderId,
      orderAmount: numericAmount,
      orderCurrency: 'INR',
      customerId: String(user._id),
      customerName: user.username || 'Citizen User',
      customerPhone: user.phoneNumber || '9876543210',
      customerEmail: `${user.phoneNumber}@esavai.local`,
      orderNote: `Wallet Top-up of ₹${numericAmount} for user ${user.username}`,
    });

    // Save order in our database
    await CashfreeOrder.create({
      orderId,
      cfOrderId: cfResponse.cf_order_id ? String(cfResponse.cf_order_id) : '',
      userId: user._id,
      orderAmount: numericAmount,
      orderCurrency: 'INR',
      paymentSessionId: cfResponse.payment_session_id || '',
      orderStatus: 'ACTIVE',
      customerDetails: {
        customerId: String(user._id),
        name: user.username,
        phone: user.phoneNumber,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Cashfree top-up order initialized successfully',
      data: {
        orderId,
        paymentSessionId: cfResponse.payment_session_id,
        orderAmount: numericAmount,
        currency: 'INR',
      },
    });
  } catch (error) {
    console.error('Cashfree top-up order error:', error.message);
    return res.status(error.status || 400).json({
      success: false,
      error: 'PAYMENT_GATEWAY_ERROR',
      message: error.message || 'Failed to initialize Cashfree payment order. Please ensure Cashfree credentials are valid.',
    });
  }
};

/**
 * POST /api/wallet/topup/verify
 * Client calls this after completing Cashfree checkout to verify payment server-side
 */
export const verifyTopupOrder = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'orderId is required for verification' });
    }

    const order = await CashfreeOrder.findOne({ orderId });
    if (!order) {
      return res.status(404).json({ success: false, message: 'Top-up order record not found' });
    }

    // Verify ownership
    if (String(order.userId) !== String(userId) && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Unauthorized order verification request' });
    }

    // Already credited check
    if (order.walletCredited) {
      const user = await User.findById(userId);
      return res.status(200).json({
        success: true,
        message: 'Wallet already credited for this payment',
        data: {
          walletBalance: user.walletBalance,
          alreadyCredited: true,
          orderId,
        },
      });
    }

    // Query Cashfree Server-Side API directly
    const cfOrderData = await cashfreeService.getOrder(orderId);
    let paymentDetails = [];
    try {
      paymentDetails = await cashfreeService.getOrderPayments(orderId);
    } catch {}

    const isPaid = cfOrderData.order_status === 'PAID';
    const successfulPayment = Array.isArray(paymentDetails)
      ? paymentDetails.find((p) => p.payment_status === 'SUCCESS')
      : null;

    if (!isPaid && !successfulPayment) {
      return res.status(400).json({
        success: false,
        message: `Payment is not completed. Current status: ${cfOrderData.order_status}`,
        data: {
          orderStatus: cfOrderData.order_status,
        },
      });
    }

    // Execute idempotent credit
    const result = await executeIdempotentWalletCredit({
      orderId,
      cfPaymentId: successfulPayment ? String(successfulPayment.cf_payment_id) : '',
      paymentMethod: successfulPayment ? successfulPayment.payment_group || 'CASHFREE' : 'CASHFREE',
    });

    return res.status(200).json({
      success: true,
      message: `₹${order.orderAmount} successfully credited to your wallet!`,
      data: {
        walletBalance: result.updatedBalance,
        orderId,
        creditedAmount: order.orderAmount,
        transactionId: result.transaction?.transactionId,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/wallet/debit
 * Deducts amount from available wallet balance for service application submission
 */
export const debitWalletForService = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const {
      amount,
      serviceId,
      serviceName,
      ticketNumber,
      applicantName,
      applicantPhone,
    } = req.body;

    const debitAmount = Number(amount);
    if (isNaN(debitAmount) || debitAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid debit amount specified' });
    }

    if (!ticketNumber || !serviceId) {
      return res.status(400).json({ success: false, message: 'serviceId and ticketNumber are required' });
    }

    // Check for duplicate deduction on same ticket
    const existingDebit = await WalletTransaction.findOne({
      userId,
      relatedOrderId: ticketNumber,
      type: 'DEBIT',
      status: 'SUCCESS',
    });

    if (existingDebit) {
      const user = await User.findById(userId);
      return res.status(200).json({
        success: true,
        message: 'Payment for this ticket has already been processed from wallet',
        data: {
          walletBalance: user.walletBalance,
          transactionId: existingDebit.transactionId,
          alreadyPaid: true,
        },
      });
    }

    // Fetch user before debit to record previous balance
    const userBefore = await User.findById(userId);
    if (!userBefore) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    if (userBefore.walletBalance < debitAmount) {
      return res.status(400).json({
        success: false,
        message: `Insufficient wallet balance (Current: ₹${userBefore.walletBalance.toFixed(2)}, Required: ₹${debitAmount.toFixed(2)}). Please top up via Cashfree.`,
        data: {
          currentBalance: userBefore.walletBalance,
          requiredAmount: debitAmount,
          shortfall: +(debitAmount - userBefore.walletBalance).toFixed(2),
        },
      });
    }

    // Atomic deduction ensuring balance is not exceeded concurrently
    const updatedUser = await User.findOneAndUpdate(
      {
        _id: userId,
        walletBalance: { $gte: debitAmount },
      },
      {
        $inc: { walletBalance: -debitAmount },
      },
      { new: true, runValidators: true }
    );

    if (!updatedUser) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient wallet balance or concurrent payment in progress. Please retry.',
      });
    }

    // Record immutable ledger entry
    const transactionId = `WTX_DEBIT_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const ledgerEntry = await WalletTransaction.create({
      transactionId,
      userId,
      type: 'DEBIT',
      amount: debitAmount,
      previousBalance: userBefore.walletBalance,
      updatedBalance: updatedUser.walletBalance,
      description: `Service fee paid for ${serviceName || serviceId} (Ticket: ${ticketNumber})`,
      relatedOrderId: ticketNumber,
      serviceId,
      serviceName: serviceName || serviceId,
      paymentMethod: 'WALLET',
      status: 'SUCCESS',
      metadata: {
        applicantName,
        applicantPhone,
      },
    });

    // Also record a verified Payment record for application reporting & backwards-compatibility
    try {
      await Payment.create({
        ticketNumber,
        serviceId,
        serviceName: serviceName || serviceId,
        category: 'e-Sevai Service',
        applicantName: applicantName || userBefore.username,
        applicantPhone: applicantPhone || userBefore.phoneNumber,
        amount: debitAmount,
        utrNumber: transactionId,
        upiIdUsed: 'WALLET_BALANCE',
        paymentMethod: 'Wallet Balance',
        status: 'Verified & Approved',
        verifiedBy: 'System Auto-Deduct',
        verifiedAt: new Date(),
        notes: `Deducted automatically from user wallet. Updated Balance: ₹${updatedUser.walletBalance.toFixed(2)}`,
      });
    } catch {}

    return res.status(200).json({
      success: true,
      message: `₹${debitAmount.toFixed(2)} deducted from wallet for ${serviceName || serviceId}`,
      data: {
        transactionId,
        updatedBalance: updatedUser.walletBalance,
        deductedAmount: debitAmount,
        ticketNumber,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/wallet/webhook
 * Cashfree server-to-server webhook endpoint
 */
export const handleCashfreeWebhook = async (req, res, next) => {
  try {
    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const rawBody = req.rawBody || JSON.stringify(req.body);

    // Verify webhook signature cryptographically
    const isValid = cashfreeService.verifyWebhookSignature({
      signature,
      rawBody,
      timestamp,
    });

    if (!isValid) {
      return res.status(401).json({ success: false, message: 'Invalid Cashfree webhook signature' });
    }

    const payload = req.body;
    const eventType = payload.type;
    const orderData = payload.data?.order || payload.order;
    const paymentData = payload.data?.payment || payload.payment;

    if (orderData && orderData.order_id) {
      const orderId = orderData.order_id;
      const orderStatus = orderData.order_status;
      const paymentStatus = paymentData?.payment_status;

      if (orderStatus === 'PAID' || paymentStatus === 'SUCCESS') {
        await executeIdempotentWalletCredit({
          orderId,
          cfPaymentId: paymentData ? String(paymentData.cf_payment_id) : '',
          paymentMethod: paymentData ? paymentData.payment_group : 'CASHFREE_WEBHOOK',
          rawWebhookData: payload,
        });
      }
    }

    return res.status(200).json({ status: 'OK' });
  } catch (error) {
    // Return 200 to acknowledge webhook receipt even if error, to prevent Cashfree spam retries
    return res.status(200).json({ status: 'ERROR_RECORDED', message: error.message });
  }
};

/**
 * GET /api/wallet/admin/overview (Admin Only)
 */
export const getAdminWalletOverview = async (req, res, next) => {
  try {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    // Aggregate total balances
    const balanceAgg = await User.aggregate([
      { $group: { _id: null, totalBalance: { $sum: '$walletBalance' }, userCount: { $sum: 1 } } },
    ]);
    const totalCirculatingBalance = balanceAgg[0]?.totalBalance || 0;
    const totalUsers = balanceAgg[0]?.userCount || 0;

    // Aggregate credit vs debit transactions
    const txnStats = await WalletTransaction.aggregate([
      {
        $group: {
          _id: '$type',
          totalAmount: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]);

    const statsMap = {};
    txnStats.forEach((s) => {
      statsMap[s._id] = { total: s.totalAmount, count: s.count };
    });

    // Recent 10 transactions
    const recentTransactions = await WalletTransaction.find()
      .populate('userId', 'username phoneNumber')
      .sort({ createdAt: -1 })
      .limit(10);

    return res.status(200).json({
      success: true,
      data: {
        totalCirculatingBalance,
        totalUsers,
        credits: statsMap['CREDIT'] || { total: 0, count: 0 },
        debits: statsMap['DEBIT'] || { total: 0, count: 0 },
        recentTransactions,
        gateway: {
          provider: 'Cashfree Payment Gateway',
          env: process.env.CASHFREE_ENV || 'sandbox',
          appId: (process.env.CASHFREE_APP_ID || '').slice(0, 8) + '...',
          minTopup: MIN_TOPUP,
          maxTopup: MAX_TOPUP,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/wallet/admin/transactions (Admin Only)
 */
export const getAdminWalletTransactions = async (req, res, next) => {
  try {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    const { page = 1, limit = 50, type, search } = req.query;
    const query = {};

    if (type && type !== 'ALL') {
      query.type = type.toUpperCase();
    }

    if (search) {
      const regex = new RegExp(search, 'i');
      query.$or = [
        { transactionId: regex },
        { relatedOrderId: regex },
        { cashfreeOrderId: regex },
        { description: regex },
        { serviceName: regex },
      ];
    }

    const total = await WalletTransaction.countDocuments(query);
    const transactions = await WalletTransaction.find(query)
      .populate('userId', 'username phoneNumber')
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit));

    return res.status(200).json({
      success: true,
      data: {
        transactions,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          pages: Math.ceil(total / Number(limit)) || 1,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/wallet/admin/adjust (Admin Only)
 * Manual balance adjustment with mandatory audit description
 */
export const adminAdjustWallet = async (req, res, next) => {
  try {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    const { userId, type, amount, reason } = req.body;
    if (!userId || !type || !amount || !reason) {
      return res.status(400).json({
        success: false,
        message: 'userId, type (CREDIT/DEBIT), amount, and reason are required',
      });
    }

    const adjustAmount = Number(amount);
    if (isNaN(adjustAmount) || adjustAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid adjustment amount' });
    }

    const userBefore = await User.findById(userId);
    if (!userBefore) {
      return res.status(404).json({ success: false, message: 'Target user not found' });
    }

    if (type === 'DEBIT' && userBefore.walletBalance < adjustAmount) {
      return res.status(400).json({
        success: false,
        message: `Cannot debit: User balance (₹${userBefore.walletBalance}) is less than requested amount (₹${adjustAmount})`,
      });
    }

    const incValue = type === 'CREDIT' ? adjustAmount : -adjustAmount;
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $inc: { walletBalance: incValue } },
      { new: true, runValidators: true }
    );

    const transactionId = `WTX_ADJ_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const ledgerEntry = await WalletTransaction.create({
      transactionId,
      userId,
      type: 'ADJUSTMENT',
      amount: adjustAmount,
      previousBalance: userBefore.walletBalance,
      updatedBalance: updatedUser.walletBalance,
      description: `[ADMIN ADJUSTMENT] ${type}: ${reason} (by ${req.user.username})`,
      paymentMethod: 'ADMIN_PANEL',
      status: 'SUCCESS',
      metadata: {
        adjustedBy: req.user.username,
        reason,
        direction: type,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Wallet balance adjusted by ₹${adjustAmount} (${type}). Updated balance: ₹${updatedUser.walletBalance}`,
      data: {
        updatedBalance: updatedUser.walletBalance,
        transaction: ledgerEntry,
      },
    });
  } catch (error) {
    next(error);
  }
};
