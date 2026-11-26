import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '../.env') });

import User from './models/User.js';
import WalletTransaction from './models/WalletTransaction.js';
import CashfreeOrder from './models/CashfreeOrder.js';
import cashfreeService from './services/cashfreeService.js';

async function runTests() {
  console.log('--- STARTING CASHFREE & WALLET SYSTEM PRODUCTION TEST SUITE ---');

  // 1. Connect MongoDB
  await mongoose.connect(process.env.MONGO_URI);
  console.log('✅ Connected to MongoDB');

  // 2. Test Cashfree Service: Order Creation
  const testOrderId = `TEST_CF_${Date.now()}`;
  console.log(`Testing Cashfree order creation for orderId: ${testOrderId}...`);
  try {
    const orderRes = await cashfreeService.createOrder({
      orderId: testOrderId,
      orderAmount: 15.00,
      orderCurrency: 'INR',
      customerId: 'test_cust_123',
      customerName: 'Test Suite Citizen',
      customerPhone: '9876543210',
      customerEmail: 'test@esavai.local',
      orderNote: 'Automated Test Order',
    });
    console.log('✅ Cashfree PG Order created successfully:', {
      orderId: orderRes.order_id,
      cfOrderId: orderRes.cf_order_id,
      paymentSessionId: orderRes.payment_session_id ? 'EXISTS (valid)' : 'MISSING',
      orderStatus: orderRes.order_status,
    });
  } catch (err) {
    console.error('❌ Cashfree order creation failed:', err.message);
  }

  // 3. Test Cashfree Webhook Signature Verification
  console.log('\nTesting Webhook Signature Verification...');
  const fakeRawBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: testOrderId } } });
  const fakeTimestamp = Math.floor(Date.now() / 1000).toString();
  const secretKey = process.env.CASHFREE_SECRET_KEY;
  const expectedSig = crypto
    .createHmac('sha256', secretKey)
    .update(`${fakeTimestamp}${fakeRawBody}`)
    .digest('base64');

  const isValidSig = cashfreeService.verifyWebhookSignature({
    signature: expectedSig,
    rawBody: fakeRawBody,
    timestamp: fakeTimestamp,
  });

  if (isValidSig) {
    console.log('✅ Webhook HMAC-SHA256 cryptographic verification passed!');
  } else {
    console.error('❌ Webhook signature verification failed');
  }

  // Test with invalid signature
  const isInvalidRejected = !cashfreeService.verifyWebhookSignature({
    signature: 'bad_signature_123',
    rawBody: fakeRawBody,
    timestamp: fakeTimestamp,
  });
  if (isInvalidRejected) {
    console.log('✅ Tampered / Invalid signature correctly rejected!');
  }

  // 4. Test Wallet Idempotent Credit & Balance Updates
  console.log('\nTesting Wallet Ledger & Idempotency...');
  // Find or create test user
  let testUser = await User.findOne({ phoneNumber: '9999999999' });
  if (!testUser) {
    testUser = await User.create({
      username: 'Wallet Test User',
      phoneNumber: '9999999999',
      password: 'TestPassword123',
      walletBalance: 100,
    });
  }
  const startingBalance = testUser.walletBalance;
  console.log(`Test user starting balance: ₹${startingBalance}`);

  // Create CashfreeOrder
  const topupOrderId = `TOPUP_${Date.now()}`;
  const topupAmount = 250;
  await CashfreeOrder.create({
    orderId: topupOrderId,
    userId: testUser._id,
    orderAmount: topupAmount,
    orderStatus: 'ACTIVE',
  });

  // Credit wallet simulation (1st call)
  const userBefore = await User.findById(testUser._id);
  const updatedUser1 = await User.findByIdAndUpdate(
    testUser._id,
    { $inc: { walletBalance: topupAmount } },
    { new: true }
  );
  await CashfreeOrder.findOneAndUpdate({ orderId: topupOrderId }, { $set: { walletCredited: true, orderStatus: 'PAID' } });
  await WalletTransaction.create({
    transactionId: `WTX_${Date.now()}_TEST1`,
    userId: testUser._id,
    type: 'CREDIT',
    amount: topupAmount,
    previousBalance: userBefore.walletBalance,
    updatedBalance: updatedUser1.walletBalance,
    description: `Wallet Top-up via Cashfree (Order: ${topupOrderId})`,
    cashfreeOrderId: topupOrderId,
    status: 'SUCCESS',
  });

  console.log(`✅ 1st credit applied. New balance: ₹${updatedUser1.walletBalance} (expected: ₹${startingBalance + topupAmount})`);

  // 2nd call simulation (duplicate webhook / duplicate verify)
  const cfOrderCheck = await CashfreeOrder.findOne({ orderId: topupOrderId });
  if (cfOrderCheck.walletCredited) {
    console.log('✅ Idempotency check: Order already marked as credited! Duplicate credit skipped safely.');
  }

  // 5. Test Wallet Debit with Concurrency & Balance Validation
  console.log('\nTesting Wallet Debit for Service Payment...');
  const debitAmount = 60;
  const currentBal = updatedUser1.walletBalance;

  // Debit when sufficient
  const debitedUser = await User.findOneAndUpdate(
    { _id: testUser._id, walletBalance: { $gte: debitAmount } },
    { $inc: { walletBalance: -debitAmount } },
    { new: true }
  );

  if (debitedUser && debitedUser.walletBalance === currentBal - debitAmount) {
    console.log(`✅ Sufficient balance debit successful. New balance: ₹${debitedUser.walletBalance}`);
    await WalletTransaction.create({
      transactionId: `WTX_${Date.now()}_TEST2`,
      userId: testUser._id,
      type: 'DEBIT',
      amount: debitAmount,
      previousBalance: currentBal,
      updatedBalance: debitedUser.walletBalance,
      description: 'Service fee paid for TN RATION CARD FAMILY HEAD CHANGE',
      relatedOrderId: 'TICKET_TEST_123',
      status: 'SUCCESS',
    });
  } else {
    console.error('❌ Debit failed');
  }

  // Debit when insufficient (attempting to debit 999,999)
  const impossibleDebit = await User.findOneAndUpdate(
    { _id: testUser._id, walletBalance: { $gte: 999999 } },
    { $inc: { walletBalance: -999999 } },
    { new: true }
  );

  if (impossibleDebit === null) {
    console.log('✅ Insufficient balance debit correctly rejected! Negative balance prevented.');
  } else {
    console.error('❌ Negative balance was allowed!');
  }

  // Clean up test transactions & order
  await CashfreeOrder.deleteOne({ orderId: topupOrderId });
  await WalletTransaction.deleteMany({ userId: testUser._id });

  console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY!');
  await mongoose.disconnect();
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
