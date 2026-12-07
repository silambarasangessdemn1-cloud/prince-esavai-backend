import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import User from './models/User.js';
import CashfreeOrder from './models/CashfreeOrder.js';
import WalletTransaction from './models/WalletTransaction.js';
import cashfreeService from './services/cashfreeService.js';
import {
  createTopupOrder,
  verifyTopupOrder,
  handleCashfreeWebhook,
} from './controllers/walletController.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

async function runTests() {
  console.log('🧪 Running Cashfree Wallet Top-Up Local Mock Tests...');

  // Set deterministic test env
  process.env.CASHFREE_ENV = 'sandbox';
  process.env.CASHFREE_APP_ID = 'TEST_APP_ID';
  process.env.CASHFREE_SECRET_KEY = 'TEST_SECRET_KEY';

  // In-memory mock store with snapshot/rollback for session.withTransaction
  let dbState = {
    users: new Map([
      ['user-1', { _id: 'user-1', username: 'TestCitizen', phoneNumber: '9876543210', walletBalance: 100 }],
    ]),
    orders: new Map(),
    txns: [],
  };

  let failNextLedgerInsert = false;
  let activeSession = null;

  const origStartSession = mongoose.startSession;
  const origUserFindById = User.findById;
  const origUserFindByIdAndUpdate = User.findByIdAndUpdate;
  const origOrderFindOne = CashfreeOrder.findOne;
  const origOrderFindOneAndUpdate = CashfreeOrder.findOneAndUpdate;
  const origOrderCreate = CashfreeOrder.create;
  const origTxnCreate = WalletTransaction.create;
  const origCreateOrder = cashfreeService.createOrder;
  const origGetOrder = cashfreeService.getOrder;
  const origGetOrderPayments = cashfreeService.getOrderPayments;

  try {
    // Mock mongoose session with true snapshot rollback
    mongoose.startSession = async () => {
      let snapshot = null;
      const sessionObj = {
        async withTransaction(fn) {
          snapshot = structuredClone({
            users: Array.from(dbState.users.entries()),
            orders: Array.from(dbState.orders.entries()),
            txns: dbState.txns,
          });
          activeSession = sessionObj;
          try {
            await fn();
          } catch (err) {
            // Roll back all 3 collections
            dbState.users = new Map(snapshot.users);
            dbState.orders = new Map(snapshot.orders);
            dbState.txns = snapshot.txns;
            throw err;
          } finally {
            activeSession = null;
          }
        },
        async endSession() {},
      };
      return sessionObj;
    };

    User.findById = (id) => {
      const user = dbState.users.get(String(id)) || null;
      const result = user ? { ...user } : null;
      const q = Promise.resolve(result);
      q.select = () => q;
      q.session = () => q;
      return q;
    };

    User.findByIdAndUpdate = async (id, update, opts) => {
      assert.ok(opts?.session, 'User.findByIdAndUpdate must receive session');
      const user = dbState.users.get(String(id));
      if (!user) return null;
      if (update.$inc?.walletBalance) {
        user.walletBalance = +(user.walletBalance + update.$inc.walletBalance).toFixed(2);
      }
      return { ...user };
    };

    CashfreeOrder.findOne = (filter) => {
      const order = dbState.orders.get(filter.orderId) || null;
      const q = Promise.resolve(order ? { ...order } : null);
      q.session = () => q;
      return q;
    };

    CashfreeOrder.findOneAndUpdate = async (filter, update, opts) => {
      assert.ok(opts?.session, 'CashfreeOrder.findOneAndUpdate must receive session');
      const order = dbState.orders.get(filter.orderId);
      if (!order) return null;
      if (filter.walletCredited !== undefined && order.walletCredited !== filter.walletCredited) {
        return null;
      }
      Object.assign(order, update.$set);
      return { ...order };
    };

    CashfreeOrder.create = async (doc) => {
      const stored = { ...doc, walletCredited: Boolean(doc.walletCredited), orderCurrency: doc.orderCurrency || 'INR' };
      dbState.orders.set(stored.orderId, stored);
      return stored;
    };

    WalletTransaction.create = async (docs, opts) => {
      assert.ok(opts?.session, 'WalletTransaction.create must receive session');
      if (failNextLedgerInsert) {
        failNextLedgerInsert = false;
        throw new Error('Simulated WalletTransaction insert failure');
      }
      const arr = Array.isArray(docs) ? docs : [docs];
      dbState.txns.push(...arr);
      return arr;
    };

    cashfreeService.createOrder = async ({ orderId, orderAmount }) => ({
      cf_order_id: `CF_${orderId}`,
      payment_session_id: `session_${orderId}`,
      order_amount: orderAmount,
    });

    // ── TEST 1: Decimal validation & checkoutMode in createTopupOrder ────────
    {
      const badRes = createMockRes();
      await createTopupOrder({ user: { _id: 'user-1' }, body: { amount: 10.123 } }, badRes, (e) => { throw e; });
      assert.equal(badRes.statusCode, 400);

      process.env.CASHFREE_ENV = 'production';
      const prodRes = createMockRes();
      await createTopupOrder({ user: { _id: 'user-1' }, body: { amount: '50.25' } }, prodRes, (e) => { throw e; });
      assert.equal(prodRes.statusCode, 201);
      assert.equal(prodRes.body.data.checkoutMode, 'production');
      assert.equal(prodRes.body.data.orderAmount, 50.25);
      process.env.CASHFREE_ENV = 'sandbox';
      console.log('✓ Test 1 passed: Amount decimal validation & dynamic checkoutMode');
    }

    // ── TEST 2: Missing credentials fail clearly (no hardcoded fallback) ─────
    {
      const savedId = process.env.CASHFREE_APP_ID;
      const savedSecret = process.env.CASHFREE_SECRET_KEY;
      process.env.CASHFREE_APP_ID = '';
      process.env.CASHFREE_SECRET_KEY = '';
      process.env.CASHFREE_ENV = 'production';
      assert.throws(() => cashfreeService.assertConfigured(), /Cashfree production credentials are missing/);
      process.env.CASHFREE_APP_ID = savedId;
      process.env.CASHFREE_SECRET_KEY = savedSecret;
      process.env.CASHFREE_ENV = 'sandbox';
      console.log('✓ Test 2 passed: Missing credentials fail clearly without hardcoded fallback');
    }

    // ── TEST 3: Rollback on ledger failure & successful retry after rollback ─
    {
      const orderId = 'CF_TOPUP_ROLLBACK_1';
      await CashfreeOrder.create({
        orderId,
        cfOrderId: 'CF_999',
        userId: 'user-1',
        orderAmount: 200,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentStatus: 'PENDING',
        walletCredited: false,
      });

      cashfreeService.getOrder = async () => ({
        order_id: orderId,
        cf_order_id: 'CF_999',
        order_amount: 200,
        order_currency: 'INR',
        order_status: 'PAID',
      });
      cashfreeService.getOrderPayments = async () => ([
        { cf_payment_id: 'PAY_999', payment_status: 'SUCCESS', payment_amount: 200, payment_currency: 'INR', payment_group: 'upi' },
      ]);

      failNextLedgerInsert = true;
      const res1 = createMockRes();
      let caughtErr = null;
      await verifyTopupOrder({ user: { _id: 'user-1', role: 'citizen' }, body: { orderId } }, res1, (err) => { caughtErr = err; });
      assert.ok(caughtErr, 'Should propagate transaction error');
      assert.equal(dbState.users.get('user-1').walletBalance, 100, 'Balance must be rolled back');
      assert.equal(dbState.orders.get(orderId).walletCredited, false, 'walletCredited must remain false');
      assert.equal(dbState.txns.length, 0, 'No ledger entry should exist after rollback');

      // Retry should now succeed cleanly
      const res2 = createMockRes();
      await verifyTopupOrder({ user: { _id: 'user-1', role: 'citizen' }, body: { orderId } }, res2, (err) => { throw err; });
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.body.data.walletBalance, 300);
      assert.equal(dbState.users.get('user-1').walletBalance, 300);
      assert.equal(dbState.orders.get(orderId).walletCredited, true);
      assert.equal(dbState.txns.length, 1);
      assert.equal(dbState.txns[0].previousBalance, 100);
      assert.equal(dbState.txns[0].updatedBalance, 300);
      console.log('✓ Test 3 passed: Transaction rollback on ledger failure & clean retry recovery');
    }

    // ── TEST 4: Concurrent webhook + /topup/verify credit only once ──────────
    {
      const orderId = 'CF_TOPUP_CONCURRENT_1';
      await CashfreeOrder.create({
        orderId,
        cfOrderId: 'CF_888',
        userId: 'user-1',
        orderAmount: 150,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentStatus: 'PENDING',
        walletCredited: false,
      });

      cashfreeService.getOrder = async () => ({
        order_id: orderId,
        cf_order_id: 'CF_888',
        order_amount: 150,
        order_currency: 'INR',
        order_status: 'PAID',
      });
      cashfreeService.getOrderPayments = async () => ([
        { cf_payment_id: 'PAY_888', payment_status: 'SUCCESS', payment_amount: 150, payment_currency: 'INR', payment_group: 'upi' },
      ]);

      const webhookPayload = {
        type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
          order: { order_id: orderId, cf_order_id: 'CF_888', order_amount: 150, order_currency: 'INR', order_status: 'PAID' },
          payment: { cf_payment_id: 'PAY_888', payment_status: 'SUCCESS', payment_amount: 150, payment_currency: 'INR', payment_group: 'upi' },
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
          { user: { _id: 'user-1', role: 'citizen' }, body: { orderId } },
          verifyRes,
          (e) => { throw e; }
        ),
      ]);

      assert.equal(whRes.statusCode, 200);
      assert.equal(verifyRes.statusCode, 200);
      assert.equal(dbState.users.get('user-1').walletBalance, 450, 'Wallet must be credited only once (300 + 150)');
      assert.equal(dbState.txns.length, 2, 'Only one new ledger entry should be created');
      assert.ok(whRes.body.alreadyCredited || verifyRes.body.data.alreadyCredited, 'One caller must report alreadyCredited');
      console.log('✓ Test 4 passed: Concurrent webhook & /topup/verify idempotency');
    }

    // ── TEST 5: Amount/Currency mismatch & Ownership checks ──────────────────
    {
      const orderId = 'CF_TOPUP_MISMATCH_1';
      await CashfreeOrder.create({
        orderId,
        cfOrderId: 'CF_777',
        userId: 'user-1',
        orderAmount: 100,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentStatus: 'PENDING',
        walletCredited: false,
      });

      // Ownership check
      const forbiddenRes = createMockRes();
      await verifyTopupOrder({ user: { _id: 'other-user', role: 'citizen' }, body: { orderId } }, forbiddenRes, (e) => { throw e; });
      assert.equal(forbiddenRes.statusCode, 403);

      // Amount mismatch on /topup/verify
      cashfreeService.getOrder = async () => ({
        order_id: orderId,
        cf_order_id: 'CF_777',
        order_amount: 999,
        order_currency: 'INR',
        order_status: 'PAID',
      });
      cashfreeService.getOrderPayments = async () => [];
      const mismatchVerifyRes = createMockRes();
      await verifyTopupOrder({ user: { _id: 'user-1', role: 'citizen' }, body: { orderId } }, mismatchVerifyRes, (e) => { throw e; });
      assert.equal(mismatchVerifyRes.statusCode, 400);
      assert.equal(mismatchVerifyRes.body.error, 'ORDER_VERIFICATION_MISMATCH');

      // Currency mismatch on /webhook
      const badCurrencyPayload = {
        data: {
          order: { order_id: orderId, cf_order_id: 'CF_777', order_amount: 100, order_currency: 'USD', order_status: 'PAID' },
          payment: { cf_payment_id: 'PAY_777', payment_status: 'SUCCESS', payment_amount: 100, payment_currency: 'USD' },
        },
      };
      const rawBody = JSON.stringify(badCurrencyPayload);
      const ts = String(Date.now());
      const sig = signWebhook(process.env.CASHFREE_SECRET_KEY, ts, rawBody);
      const mismatchWhRes = createMockRes();
      await handleCashfreeWebhook(
        { headers: { 'x-webhook-signature': sig, 'x-webhook-timestamp': ts }, rawBody, body: badCurrencyPayload },
        mismatchWhRes,
        (e) => { throw e; }
      );
      assert.equal(mismatchWhRes.statusCode, 400);
      assert.equal(dbState.users.get('user-1').walletBalance, 450, 'Balance unchanged after mismatches');
      console.log('✓ Test 5 passed: Ownership, amount mismatch, and currency mismatch checks');
    }

    // ── TEST 6: Frontend modals use dynamic checkoutMode (no hardcoded sandbox)
    {
      const checkoutModalSrc = fs.readFileSync(
        path.resolve(__dirname, '../../princess-a-to-z-business (3)/src/components/WalletCheckoutModal.tsx'),
        'utf8'
      );
      const walletModalSrc = fs.readFileSync(
        path.resolve(__dirname, '../../princess-a-to-z-business (3)/src/components/WalletModal.tsx'),
        'utf8'
      );
      assert.ok(checkoutModalSrc.includes('getCashfreeInstance(orderData.checkoutMode)'));
      assert.ok(!checkoutModalSrc.includes("getCashfreeInstance('sandbox')"));
      assert.ok(walletModalSrc.includes('getCashfreeInstance(orderData.checkoutMode)'));
      assert.ok(!walletModalSrc.includes("getCashfreeInstance('sandbox')"));
      console.log('✓ Test 6 passed: Both wallet modals use dynamic checkoutMode');
    }

    console.log('\n🎉 All Cashfree top-up verification tests passed!');
  } finally {
    mongoose.startSession = origStartSession;
    User.findById = origUserFindById;
    User.findByIdAndUpdate = origUserFindByIdAndUpdate;
    CashfreeOrder.findOne = origOrderFindOne;
    CashfreeOrder.findOneAndUpdate = origOrderFindOneAndUpdate;
    CashfreeOrder.create = origOrderCreate;
    WalletTransaction.create = origTxnCreate;
    cashfreeService.createOrder = origCreateOrder;
    cashfreeService.getOrder = origGetOrder;
    cashfreeService.getOrderPayments = origGetOrderPayments;
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
