import mongoose from 'mongoose';
import User from '../models/User.js';
import WalletTransaction from '../models/WalletTransaction.js';
import CashfreeOrder from '../models/CashfreeOrder.js';
import Payment from '../models/Payment.js';
import cashfreeService from '../services/cashfreeService.js';

const MIN_TOPUP = Number(process.env.MIN_WALLET_TOPUP) || 10;
const MAX_TOPUP = Number(process.env.MAX_WALLET_TOPUP) || 50000;

/**
 * Helper: Validate Cashfree order/payment payload against our stored CashfreeOrder
 */
function validateCashfreeOrderMatch(storedOrder, cfOrderData, paymentData = null) {
  if (!cfOrderData || String(cfOrderData.order_id || '') !== String(storedOrder.orderId)) {
    return 'Cashfree order_id mismatch';
  }

  if (
    storedOrder.cfOrderId &&
    cfOrderData.cf_order_id &&
    String(cfOrderData.cf_order_id) !== String(storedOrder.cfOrderId)
  ) {
    return 'Cashfree cf_order_id mismatch';
  }

  const cfAmount = Number(cfOrderData.order_amount);
  if (!Number.isFinite(cfAmount) || Math.abs(cfAmount - Number(storedOrder.orderAmount)) >= 0.001) {
    return `Cashfree order_amount mismatch (expected ${storedOrder.orderAmount}, got ${cfOrderData.order_amount})`;
  }

  const expectedCurrency = String(storedOrder.orderCurrency || 'INR').toUpperCase();
  const cfCurrency = String(cfOrderData.order_currency || '').toUpperCase();
  if (!cfCurrency || cfCurrency !== expectedCurrency) {
    return `Cashfree order_currency mismatch (expected ${expectedCurrency}, got ${cfOrderData.order_currency})`;
  }

  if (paymentData) {
    if (paymentData.payment_currency !== undefined && paymentData.payment_currency !== null) {
      const payCurrency = String(paymentData.payment_currency).toUpperCase();
      if (payCurrency !== expectedCurrency) {
        return `Cashfree payment_currency mismatch (expected ${expectedCurrency}, got ${paymentData.payment_currency})`;
      }
    }
    if (paymentData.payment_amount !== undefined && paymentData.payment_amount !== null) {
      const payAmount = Number(paymentData.payment_amount);
      if (!Number.isFinite(payAmount) || Math.abs(payAmount - Number(storedOrder.orderAmount)) >= 0.001) {
        return `Cashfree payment_amount mismatch (expected ${storedOrder.orderAmount}, got ${paymentData.payment_amount})`;
      }
    }
  }

  return null;
}

/**
 * Helper: Idempotently credit wallet after verified Cashfree payment
 * Uses a single MongoDB transaction across CashfreeOrder, User, and WalletTransaction.
 */
async function executeIdempotentWalletCredit({
  orderId,
  cfPaymentId = '',
  paymentMethod = 'CASHFREE',
  rawWebhookData = null,
}) {
  const session = await mongoose.startSession();
  let txResult;

  try {
    await session.withTransaction(async () => {
      // 1. Conditionally claim the order atomically inside the transaction
      const updateSet = {
        orderStatus: 'PAID',
        paymentStatus: 'SUCCESS',
        walletCredited: true,
        creditedAt: new Date(),
      };
      if (cfPaymentId) updateSet.cfPaymentId = cfPaymentId;
      if (paymentMethod) updateSet.paymentMethod = paymentMethod;
      if (rawWebhookData) {
        updateSet.webhookReceived = true;
        updateSet.webhookData = rawWebhookData;
      }

      const lockedOrder = await CashfreeOrder.findOneAndUpdate(
        { orderId, walletCredited: false },
        { $set: updateSet },
        { new: true, session }
      );

      if (!lockedOrder) {
        const existingOrder = await CashfreeOrder.findOne({ orderId }).session(session);
        if (!existingOrder) {
          throw new Error(`Order ${orderId} not found in database`);
        }
        const user = await User.findById(existingOrder.userId).session(session);
        txResult = {
          alreadyCredited: true,
          user,
          cfOrder: existingOrder,
          updatedBalance: user?.walletBalance || 0,
        };
        return;
      }

      // 2. Atomically increment User balance
      const topupAmount = Number(lockedOrder.orderAmount);
      const updatedUser = await User.findByIdAndUpdate(
        lockedOrder.userId,
        { $inc: { walletBalance: topupAmount } },
        { new: true, runValidators: true, session }
      );

      if (!updatedUser) {
        throw new Error(`User ${lockedOrder.userId} not found for wallet credit`);
      }

      const updatedBalance = Math.round(Number(updatedUser.walletBalance) * 100) / 100;
      const previousBalance = Math.max(0, Math.round((updatedBalance - topupAmount) * 100) / 100);

      // 3. Create immutable CREDIT ledger record
      const transactionId = `WTX_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
      const [ledgerEntry] = await WalletTransaction.create(
        [
          {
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
          },
        ],
        { session }
      );

      txResult = {
        alreadyCredited: false,
        user: updatedUser,
        cfOrder: lockedOrder,
        transaction: ledgerEntry,
        updatedBalance,
      };
    });
  } finally {
    await session.endSession();
  }

  return txResult;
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
    const rawAmountStr = amount === undefined || amount === null ? '' : String(amount).trim();
    const numericAmount = Number(amount);

    if (
      !rawAmountStr ||
      !Number.isFinite(numericAmount) ||
      !/^\d+(\.\d{1,2})?$/.test(rawAmountStr) ||
      Math.abs(Math.round(numericAmount * 100) - numericAmount * 100) > 1e-9
    ) {
      return res.status(400).json({
        success: false,
        message: 'Top-up amount must be a valid positive number with at most 2 decimal places',
      });
    }

    if (numericAmount < MIN_TOPUP || numericAmount > MAX_TOPUP) {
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
        checkoutMode: cashfreeService.getCheckoutMode(),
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

    // Validate Cashfree order reference, amount, and currency against stored order
    const mismatchError = validateCashfreeOrderMatch(order, cfOrderData, successfulPayment);
    if (mismatchError) {
      return res.status(400).json({
        success: false,
        error: 'ORDER_VERIFICATION_MISMATCH',
        message: mismatchError,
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
      message: result.alreadyCredited
        ? 'Wallet already credited for this payment'
        : `₹${order.orderAmount} successfully credited to your wallet!`,
      data: {
        walletBalance: result.updatedBalance,
        orderId,
        creditedAmount: result.alreadyCredited ? 0 : order.orderAmount,
        alreadyCredited: Boolean(result.alreadyCredited),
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
 * POST /api/wallet/refund
 * Automatically refunds a debited service fee if the subsequent form submission failed
 */
export const refundFailedDebit = async (req, res, next) => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const { transactionId, reason } = req.body;
    if (!transactionId) {
      return res.status(400).json({ success: false, message: 'transactionId is required for refund' });
    }

    // Locate the original DEBIT transaction owned by this user
    const debitTxn = await WalletTransaction.findOne({
      transactionId,
      userId,
      type: 'DEBIT',
      status: 'SUCCESS',
    });

    if (!debitTxn) {
      return res.status(404).json({
        success: false,
        message: 'Original debit transaction not found for this account',
      });
    }

    // Idempotency guard: prevent double-refunding the same transaction
    const existingRefund = await WalletTransaction.findOne({
      userId,
      type: 'REFUND',
      paymentReferenceId: transactionId,
      status: 'SUCCESS',
    });

    if (existingRefund) {
      const currentUser = await User.findById(userId);
      return res.status(200).json({
        success: true,
        message: 'Transaction already refunded to wallet',
        data: {
          refundTransactionId: existingRefund.transactionId,
          updatedBalance: currentUser?.walletBalance ?? existingRefund.updatedBalance,
          refundedAmount: debitTxn.amount,
          alreadyRefunded: true,
        },
      });
    }

    const userBefore = await User.findById(userId);
    if (!userBefore) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    // Atomically credit the debited amount back to user's wallet
    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $inc: { walletBalance: debitTxn.amount } },
      { new: true, runValidators: true }
    );

    const refundTransactionId = `WTX_REFUND_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    await WalletTransaction.create({
      transactionId: refundTransactionId,
      userId,
      type: 'REFUND',
      amount: debitTxn.amount,
      previousBalance: userBefore.walletBalance,
      updatedBalance: updatedUser.walletBalance,
      description: `Auto-refund for failed submission (${debitTxn.serviceName || debitTxn.serviceId}): ${reason || 'Submission error'}`,
      relatedOrderId: debitTxn.relatedOrderId,
      serviceId: debitTxn.serviceId,
      serviceName: debitTxn.serviceName,
      paymentReferenceId: transactionId,
      paymentMethod: 'WALLET',
      status: 'SUCCESS',
      metadata: {
        refundedDebitTransactionId: transactionId,
        reason: reason || 'Service form submission failed',
      },
    });

    // Mark the corresponding Payment record as Rejected/Refunded if it exists
    try {
      await Payment.findOneAndUpdate(
        { utrNumber: transactionId },
        {
          status: 'Rejected',
          rejectionReason: reason || 'Service form submission failed',
          notes: `Auto-refunded ₹${debitTxn.amount.toFixed(2)} back to user wallet (${refundTransactionId})`,
        }
      );
    } catch {}

    return res.status(200).json({
      success: true,
      message: `₹${debitTxn.amount.toFixed(2)} automatically refunded to your wallet`,
      data: {
        refundTransactionId,
        updatedBalance: updatedUser.walletBalance,
        refundedAmount: debitTxn.amount,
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
        const storedOrder = await CashfreeOrder.findOne({ orderId });
        if (!storedOrder) {
          return res.status(404).json({
            success: false,
            message: `Order ${orderId} not found`,
          });
        }

        const mismatchError = validateCashfreeOrderMatch(storedOrder, orderData, paymentData);
        if (mismatchError) {
          return res.status(400).json({
            success: false,
            error: 'ORDER_VERIFICATION_MISMATCH',
            message: mismatchError,
          });
        }

        const creditResult = await executeIdempotentWalletCredit({
          orderId,
          cfPaymentId: paymentData ? String(paymentData.cf_payment_id) : '',
          paymentMethod: paymentData ? paymentData.payment_group : 'CASHFREE_WEBHOOK',
          rawWebhookData: payload,
        });

        return res.status(200).json({
          status: 'OK',
          alreadyCredited: Boolean(creditResult?.alreadyCredited),
        });
      }
    }

    return res.status(200).json({ status: 'OK' });
  } catch (error) {
    // Return 500 so Cashfree retries transient processing failures
    return res.status(500).json({
      success: false,
      status: 'RETRYABLE_ERROR',
      message: error.message,
    });
  }
};

/**
 * GET /api/wallet/admin/overview (Admin Only)
 */
export const getAdminWalletOverview = async (req, res, next) => {
  try {
    const isAdmin =
      req.user?.role === 'admin' ||
      req.user?.username === 'System Administrator' ||
      req.user?.phoneNumber === '9999999999';

    if (!isAdmin) {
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
    const isAdmin =
      req.user?.role === 'admin' ||
      req.user?.username === 'System Administrator' ||
      req.user?.phoneNumber === '9999999999';

    if (!isAdmin) {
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
 * GET /api/wallet/admin/users-recharges (Admin Only)
 * Returns a comprehensive list of all registered citizens with how much they added,
 * when they did with exact date and time, and their current wallet balance.
 */
export const getAdminUsersRecharges = async (req, res, next) => {
  try {
    const isAdmin =
      req.user?.role === 'admin' ||
      req.user?.username === 'System Administrator' ||
      req.user?.phoneNumber === '9999999999';

    if (!isAdmin) {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    // 1. Fetch all users
    const users = await User.find()
      .select('username phoneNumber walletBalance createdAt')
      .sort({ createdAt: -1 });

    // 2. Fetch all CREDIT wallet transactions
    const creditTxns = await WalletTransaction.find({ type: 'CREDIT' })
      .sort({ createdAt: -1 });

    // 3. Fetch all completed Cashfree topup orders
    const cfOrders = await CashfreeOrder.find({
      $or: [{ walletCredited: true }, { orderStatus: 'PAID' }, { paymentStatus: 'SUCCESS' }],
    }).sort({ createdAt: -1 });

    // 4. Map user recharge histories
    const userList = users.map((u) => {
      const uIdStr = String(u._id);
      const uPhone = String(u.phoneNumber || '').trim();

      // Find matching transactions by userId or phone
      const userTxns = creditTxns.filter(
        (t) => String(t.userId) === uIdStr || (t.customerPhone && String(t.customerPhone).trim() === uPhone)
      );

      // Find matching Cashfree orders
      const userOrders = cfOrders.filter(
        (o) =>
          String(o.userId) === uIdStr ||
          (o.customerDetails?.phone && String(o.customerDetails.phone).trim() === uPhone)
      );

      // Combine recharges
      const rechargesMap = new Map();

      // Add transactions
      userTxns.forEach((tx) => {
        const key = tx.cashfreeOrderId || tx.relatedOrderId || tx.transactionId || String(tx._id);
        const txDate = tx.createdAt ? new Date(tx.createdAt) : new Date();
        rechargesMap.set(key, {
          transactionId: tx.transactionId || `TXN_${Date.now()}`,
          orderId: tx.cashfreeOrderId || tx.relatedOrderId || 'CF_TOPUP',
          amount: Number(tx.amount) || 0,
          balanceAfter: Number(tx.updatedBalance) || 0,
          paymentMethod: tx.paymentMethod || 'Cashfree PG',
          createdAt: tx.createdAt || new Date().toISOString(),
          dateFormatted: txDate.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          }),
          timeFormatted: txDate.toLocaleTimeString('en-IN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true,
          }),
          status: tx.status || 'SUCCESS',
          description: tx.description || 'Wallet Recharge',
        });
      });

      // Also merge any Cashfree orders that might not have a transaction duplicate
      userOrders.forEach((o) => {
        const key = o.orderId;
        if (!rechargesMap.has(key)) {
          const oDate = o.createdAt ? new Date(o.createdAt) : new Date();
          rechargesMap.set(key, {
            transactionId: o.cfPaymentId || o.orderId,
            orderId: o.orderId,
            amount: Number(o.orderAmount) || 0,
            balanceAfter: Number(u.walletBalance) || 0,
            paymentMethod: o.paymentMethod || 'Cashfree PG',
            createdAt: o.createdAt || new Date().toISOString(),
            dateFormatted: oDate.toLocaleDateString('en-IN', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
            }),
            timeFormatted: oDate.toLocaleTimeString('en-IN', {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
              hour12: true,
            }),
            status: o.paymentStatus || 'SUCCESS',
            description: 'Cashfree Wallet Top-Up',
          });
        }
      });

      const rechargesList = Array.from(rechargesMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );

      const totalAmountAdded = rechargesList.reduce((sum, r) => sum + r.amount, 0);

      return {
        userId: u._id,
        name: u.username || 'Citizen User',
        phone: u.phoneNumber || 'N/A',
        walletBalance: Number(u.walletBalance) || 0,
        totalAmountAdded,
        rechargeCount: rechargesList.length,
        lastRechargedAt: rechargesList[0]?.createdAt || null,
        lastRechargedTimeFormatted: rechargesList[0]
          ? `${rechargesList[0].dateFormatted} at ${rechargesList[0].timeFormatted}`
          : 'Never',
        recharges: rechargesList,
        joinedAt: u.createdAt,
      };
    });

    // Sort users: those with recharges or balances first, then by last recharge date
    userList.sort((a, b) => {
      if (b.totalAmountAdded !== a.totalAmountAdded) {
        return b.totalAmountAdded - a.totalAmountAdded;
      }
      if (b.walletBalance !== a.walletBalance) {
        return b.walletBalance - a.walletBalance;
      }
      const timeA = a.lastRechargedAt ? new Date(a.lastRechargedAt).getTime() : 0;
      const timeB = b.lastRechargedAt ? new Date(b.lastRechargedAt).getTime() : 0;
      return timeB - timeA;
    });

    const totalRechargedAllUsers = userList.reduce((sum, u) => sum + u.totalAmountAdded, 0);
    const activeRechargingUsersCount = userList.filter((u) => u.totalAmountAdded > 0).length;

    return res.status(200).json({
      success: true,
      data: {
        users: userList,
        summary: {
          totalUsers: users.length,
          activeRechargingUsers: activeRechargingUsersCount,
          totalRechargedAllUsers,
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
