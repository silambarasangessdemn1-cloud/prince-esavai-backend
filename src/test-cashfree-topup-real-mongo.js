import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import User from './models/User.js';
import CashfreeOrder from './models/CashfreeOrder.js';
import WalletTransaction from './models/WalletTransaction.js';
import cashfreeService from './services/cashfreeService.js';
import {
  verifyTopupOrder,
  handleCashfreeWebhook,
} from './controllers/walletController.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

function signWebhook(secret, timestamp, rawBody) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}${rawBody}`)
    .digest('base64');
}

async function main() {
  const testMongoUri = process.env.TEST_MONGO_URI?.trim();
  if (!testMongoUri) {
    console.error(
      '❌ BLOCKED: TEST_MONGO_URI is required to run real-MongoDB transaction tests against an isolated staging/test database.'
    );
    console.error('   Example: TEST_MONGO_URI="mongodb+srv://.../prince_esavai_staging?retryWrites=true&w=majority" node src/test-cashfree-topup-real-mongo.js');
    process.exit(1);
  }

  if (process.env.MONGO_URI && testMongoUri === process.env.MONGO_URI.trim()) {
    console.error('❌ BLOCKED: TEST_MONGO_URI must not match production MONGO_URI.');
    process.exit(1);
  }

  await mongoose.connect(testMongoUri, { serverSelectionTimeoutMS: 8000 });
  const dbName = mongoose.connection.name;
  if (!dbName || dbName === 'prince_esavai' || dbName === 'test') {
    await mongoose.disconnect();
    console.error(`❌ BLOCKED: Refusing to run against non-isolated database "${dbName}". Use a dedicated staging/test database name.`);
    process.exit(1);
  }

  // Verify replica set topology (required for multi-document transactions)
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName) {
    await mongoose.disconnect();
    console.error('❌ BLOCKED: Connected MongoDB is standalone (no replica set). Multi-document transactions require a replica set.');
    process.exit(1);
  }

  console.log(`✅ Connected to isolated replica-set DB "${dbName}" (set: ${hello.setName})`);

  process.env.CASHFREE_ENV = 'sandbox';
  process.env.CASHFREE_APP_ID = process.env.CASHFREE_APP_ID || 'TEST_STAGING_APP_ID';
  process.env.CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY || 'TEST_STAGING_SECRET_KEY';

  const origGetOrder = cashfreeService.getOrder;
  const origGetOrderPayments = cashfreeService.getOrderPayments;
  const origTxnCreate = WalletTransaction.create.bind(WalletTransaction);

  const testRunId = Date.now().toString(36).toUpperCase();
  const createdOrderIds = [];
  let testUser = null;

  try {
    testUser = await User.create({
      username: `StageTest_${testRunId}`,
      phoneNumber: `99${String(Date.now()).slice(-8)}`,
      password: 'TestPassword123!',
      role: 'user',
      walletBalance: 100,
    });

    // ── 1. Concurrent webhook + /topup/verify against real MongoDB ───────────
    {
      const orderId = `CF_STAGE_CONC_${testRunId}`;
      createdOrderIds.push(orderId);

      await CashfreeOrder.create({
        orderId,
        cfOrderId: `CF_${testRunId}_1`,
        userId: testUser._id,
        orderAmount: 150,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentStatus: 'PENDING',
        walletCredited: false,
      });

      cashfreeService.getOrder = async () => ({
        order_id: orderId,
        cf_order_id: `CF_${testRunId}_1`,
        order_amount: 150,
        order_currency: 'INR',
        order_status: 'PAID',
      });
      cashfreeService.getOrderPayments = async () => ([
        {
          cf_payment_id: `PAY_${testRunId}_1`,
          payment_status: 'SUCCESS',
          payment_amount: 150,
          payment_currency: 'INR',
          payment_group: 'upi',
        },
      ]);

      const webhookPayload = {
        type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
          order: {
            order_id: orderId,
            cf_order_id: `CF_${testRunId}_1`,
            order_amount: 150,
            order_currency: 'INR',
            order_status: 'PAID',
          },
          payment: {
            cf_payment_id: `PAY_${testRunId}_1`,
            payment_status: 'SUCCESS',
            payment_amount: 150,
            payment_currency: 'INR',
            payment_group: 'upi',
          },
        },
      };
      const rawBody = JSON.stringify(webhookPayload);
      const ts = String(Date.now());
      const sig = signWebhook(process.env.CASHFREE_SECRET_KEY, ts, rawBody);

      const whRes = createMockRes();
      const verifyRes = createMockRes();

      await Promise.all([
        handleCashfreeWebhook(
          { headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }, rawBody, body: webhookPayload },
          whRes,
          (e) => { throw e; }
        ),
        verifyTopupOrder(
          { user: { _id: testUser._id, role: 'user' }, body: { orderId } },
          verifyRes,
          (e) => { throw e; }
        ),
      ]);

      assert.equal(whRes.statusCode, 200);
      assert.equal(verifyRes.statusCode, 200);

      const updatedOrder = await CashfreeOrder.findOne({ orderId });
      const updatedUser = await User.findById(testUser._id);
      const txns = await WalletTransaction.find({ cashfreeOrderId: orderId, type: 'CREDIT', status: 'SUCCESS' });

      assert.equal(updatedOrder.walletCredited, true);
      assert.equal(updatedUser.walletBalance, 250, 'Balance must increase exactly once (100 + 150)');
      assert.equal(txns.length, 1, 'Exactly one SUCCESS CREDIT entry must exist');
      console.log('✓ Real MongoDB Test 1 passed: Concurrent webhook & /topup/verify');
    }

    // ── 2. Forced ledger insert failure -> rollback -> retry ─────────────────
    {
      const orderId = `CF_STAGE_RB_${testRunId}`;
      createdOrderIds.push(orderId);

      await CashfreeOrder.create({
        orderId,
        cfOrderId: `CF_${testRunId}_2`,
        userId: testUser._id,
        orderAmount: 200,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentStatus: 'PENDING',
        walletCredited: false,
      });

      cashfreeService.getOrder = async () => ({
        order_id: orderId,
        cf_order_id: `CF_${testRunId}_2`,
        order_amount: 200,
        order_currency: 'INR',
        order_status: 'PAID',
      });
      cashfreeService.getOrderPayments = async () => ([
        {
          cf_payment_id: `PAY_${testRunId}_2`,
          payment_status: 'SUCCESS',
          payment_amount: 200,
          payment_currency: 'INR',
          payment_group: 'upi',
        },
      ]);

      // Force WalletTransaction.create to fail once inside the real transaction
      WalletTransaction.create = async () => {
        WalletTransaction.create = origTxnCreate;
        throw new Error('Forced ledger insert failure for rollback test');
      };

      const failRes = createMockRes();
      let txError = null;
      await verifyTopupOrder(
        { user: { _id: testUser._id, role: 'user' }, body: { orderId } },
        failRes,
        (err) => { txError = err; }
      );
      assert.ok(txError, 'Transaction error should be propagated');

      const orderAfterRollback = await CashfreeOrder.findOne({ orderId });
      const userAfterRollback = await User.findById(testUser._id);
      const txnsAfterRollback = await WalletTransaction.find({ cashfreeOrderId: orderId });

      assert.equal(orderAfterRollback.walletCredited, false, 'walletCredited must roll back to false');
      assert.equal(orderAfterRollback.orderStatus, 'ACTIVE', 'orderStatus must roll back to ACTIVE');
      assert.equal(userAfterRollback.walletBalance, 250, 'User balance must roll back to 250');
      assert.equal(txnsAfterRollback.length, 0, 'No ledger entry may exist after rollback');

      // Retry without failure
      const retryRes = createMockRes();
      await verifyTopupOrder(
        { user: { _id: testUser._id, role: 'user' }, body: { orderId } },
        retryRes,
        (err) => { throw err; }
      );
      assert.equal(retryRes.statusCode, 200);

      const orderAfterRetry = await CashfreeOrder.findOne({ orderId });
      const userAfterRetry = await User.findById(testUser._id);
      const txnsAfterRetry = await WalletTransaction.find({ cashfreeOrderId: orderId, type: 'CREDIT', status: 'SUCCESS' });

      assert.equal(orderAfterRetry.walletCredited, true);
      assert.equal(userAfterRetry.walletBalance, 450, 'Balance must increase once on retry (250 + 200)');
      assert.equal(txnsAfterRetry.length, 1);
      assert.equal(txnsAfterRetry[0].previousBalance, 250);
      assert.equal(txnsAfterRetry[0].updatedBalance, 450);
      console.log('✓ Real MongoDB Test 2 passed: Rollback on ledger failure & single credit on retry');
    }

    console.log('\n🎉 All real-MongoDB integration tests passed!');
  } finally {
    WalletTransaction.create = origTxnCreate;
    cashfreeService.getOrder = origGetOrder;
    cashfreeService.getOrderPayments = origGetOrderPayments;

    if (createdOrderIds.length > 0) {
      await WalletTransaction.deleteMany({ cashfreeOrderId: { $in: createdOrderIds } });
      await CashfreeOrder.deleteMany({ orderId: { $in: createdOrderIds } });
    }
    if (testUser?._id) {
      await User.deleteOne({ _id: testUser._id });
    }
    await mongoose.disconnect();
  }
}

main().catch(async (err) => {
  console.error('❌ Real-MongoDB integration test failed:', err);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exit(1);
});
