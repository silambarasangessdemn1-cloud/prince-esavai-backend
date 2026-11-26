import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from './config/db.js';
import app from './app.js';
import User from './models/User.js';
import Application from './models/Application.js';
import Payment from './models/Payment.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function runProductionTestSuite() {
  console.log('====================================================');
  console.log('🚀 PRINCE E-SEVAI COMPREHENSIVE PRODUCTION TEST SUITE');
  console.log('====================================================');

  await connectDB();
  console.log('✅ MongoDB Atlas Connection Verified');

  const PORT = 5099;
  const server = app.listen(PORT, async () => {
    const baseUrl = `http://localhost:${PORT}/api`;
    let passedTests = 0;
    let failedTests = 0;

    const assert = (condition, testName, details = '') => {
      if (condition) {
        console.log(`  ✅ PASS: ${testName} ${details ? '(' + details + ')' : ''}`);
        passedTests++;
      } else {
        console.error(`  ❌ FAIL: ${testName} ${details ? '(' + details + ')' : ''}`);
        failedTests++;
      }
    };

    try {
      // 1. AUTHENTICATION & JWT TEST
      console.log('\n[1/7] Testing Authentication (Register & Login)...');
      const testPhone = '9998887776';
      await User.deleteOne({ phoneNumber: testPhone });

      const regRes = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'Production Tester',
          phoneNumber: testPhone,
          password: 'ProdPassword123!',
        }),
      });
      const regData = await regRes.json();
      const regToken = regData.data?.token;
      assert(regRes.status === 201 && regToken, 'User Registration', `Token received`);

      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: testPhone,
          password: 'ProdPassword123!',
        }),
      });
      const loginData = await loginRes.json();
      const authToken = loginData.data?.token || regToken;
      assert(loginRes.status === 200 && authToken, 'User Login', `JWT Authenticated`);

      const authHeaders = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`,
      };

      // 2. CENTRAL APPLICATIONS API (MongoDB Persistence)
      console.log('\n[2/7] Testing Central MongoDB Applications API...');
      const testAppToken = `PROD-${Date.now().toString().slice(-6)}`;
      const createAppRes = await fetch(`${baseUrl}/applications`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          tokenNumber: testAppToken,
          serviceId: 'smart_card_name_transfer',
          serviceName: 'Smart Card Name Transfer (குடும்ப அட்டை பெயர் மாற்றம்)',
          category: 'Ration',
          applicantName: 'Production Test Citizen',
          applicantPhone: testPhone,
          status: 'In Progress',
          fee: 50,
          paidAmount: 50,
          paymentMethod: 'Wallet',
          paymentStatus: 'Verified & Approved',
          details: {
            newSmartCardNumber: 'TN080012345678',
            nameTransferReason: 'Marriage Transfer',
            district: 'Chennai',
          },
        }),
      });
      const createAppBody = await createAppRes.json();
      if (createAppRes.status !== 201) console.log('❌ createAppBody Error:', JSON.stringify(createAppBody));
      assert(createAppRes.status === 201 && createAppBody.data?._id, 'Create Central Application in MongoDB', `Token: ${testAppToken}`);
      const createdAppId = createAppBody.data?._id;

      // Fetch Applications List
      const getAppsRes = await fetch(`${baseUrl}/applications?scope=all`, {
        headers: authHeaders,
      });
      const getAppsBody = await getAppsRes.json();
      assert(getAppsRes.status === 200 && Array.isArray(getAppsBody.data), 'Query Applications List from MongoDB', `${getAppsBody.data?.length} records found`);

      // Update Application Status
      let updateStatusBody = null;
      if (createdAppId) {
        const updateStatusRes = await fetch(`${baseUrl}/applications/${createdAppId}/status`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            status: 'Completed',
            remarks: 'Name transfer verification successfully approved by DSO.',
            ackNumber: 'TNPDS-NT-2026-9901',
          }),
        });
        updateStatusBody = await updateStatusRes.json();
      }
      assert(updateStatusBody?.data?.status === 'Completed', 'Update Application Status in MongoDB', `Status: Completed`);

      // Check Application Stats Overview
      const statsRes = await fetch(`${baseUrl}/applications/stats/overview`, {
        headers: authHeaders,
      });
      const statsBody = await statsRes.json();
      assert(statsRes.status === 200 && statsBody.data, 'Application Analytics Overview', `Total: ${statsBody.data?.total || 0}`);

      // 3. RATION SMART CARD QUEUE API
      console.log('\n[3/7] Testing Ration Smart Card Queue with Name Transfer...');
      const rationReqRes = await fetch(`${baseUrl}/ration/requests`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          rationCardNumber: '331234567890',
          applicantName: 'S. Rajendran',
          applicantPhone: testPhone,
          serviceType: 'Name Transfer (பெயர் மாற்றம்)',
          subServiceType: 'name_transfer',
          details: {
            newSmartCardNumber: '339876543210',
            applicantAadhaar: '998877665544',
          },
        }),
      });
      const rationReqBody = await rationReqRes.json();
      if (rationReqRes.status !== 201) console.log('❌ rationReqBody Error:', JSON.stringify(rationReqBody));
      assert(rationReqRes.status === 201 && rationReqBody.data?.ticketNumber, 'Create Ration Request (Name Transfer)', `Ticket: ${rationReqBody.data?.ticketNumber}`);

      const rationListRes = await fetch(`${baseUrl}/ration/requests?scope=all`, {
        headers: authHeaders,
      });
      const rationListBody = await rationListRes.json();
      assert(rationListRes.status === 200 && Array.isArray(rationListBody.data), 'List Ration Requests Queue', `${rationListBody.data?.length} requests`);

      // 4. PAYMENTS & DATABASE PERSISTENCE
      console.log('\n[4/7] Testing Payments Persistence in MongoDB...');
      const payToken = `PAY-TEST-${Date.now().toString().slice(-5)}`;
      const submitPayRes = await fetch(`${baseUrl}/payments/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          ticketNumber: payToken,
          serviceId: 'smart_card_name_transfer',
          serviceName: 'Smart Card Name Transfer',
          category: 'Ration',
          applicantName: 'Production Test Citizen',
          applicantPhone: testPhone,
          amount: 50,
          paymentMethod: 'Wallet',
          paymentStatus: 'Verified & Approved',
        }),
      });
      const submitPayBody = await submitPayRes.json();
      assert(submitPayRes.status === 201 && submitPayBody.data?._id, 'Record Payment in MongoDB Payment Collection', `Ref: ${submitPayBody.data?.paymentRef || payToken}`);

      const getPayRes = await fetch(`${baseUrl}/payments`, {
        headers: authHeaders,
      });
      const getPayBody = await getPayRes.json();
      const paymentCount = getPayBody.data?.payments?.length ?? (Array.isArray(getPayBody.data) ? getPayBody.data.length : (Array.isArray(getPayBody) ? getPayBody.length : 0));
      assert(getPayRes.status === 200 && getPayBody.success !== false, 'Query Payments from MongoDB', `${paymentCount} payments found`);

      // 5. WALLET & PASSBOOK API
      console.log('\n[5/7] Testing Wallet & Admin Overview API...');
      const walletRes = await fetch(`${baseUrl}/wallet/balance`, {
        headers: authHeaders,
      });
      const walletBody = await walletRes.json();
      assert(walletRes.status === 200 && walletBody.data !== undefined, 'Check Wallet Balance', `Balance: ₹${walletBody.data?.balance || 0}`);

      // 6. HEALTH & QUEUE INTEGRITY (Aadhaar, PAN, Voter, Driving, Vehicle, Pricing)
      console.log('\n[6/7] Testing Core Queue Endpoints...');
      const queues = [
        { name: 'Aadhaar Issues', url: `${baseUrl}/aadhaar/issues?limit=5` },
        { name: 'PAN Requests', url: `${baseUrl}/pan/requests?limit=5` },
        { name: 'Voter Requests', url: `${baseUrl}/voter/requests?limit=5` },
        { name: 'Driving Requests', url: `${baseUrl}/driving/requests?limit=5` },
        { name: 'Vehicle Requests', url: `${baseUrl}/vehicle/requests?limit=5` },
        { name: 'Pricing Configuration', url: `${baseUrl}/pricing` },
      ];

      for (const q of queues) {
        const res = await fetch(q.url, {
          headers: authHeaders,
        });
        const body = await res.json();
        assert(res.status === 200 && body.success !== false, `Queue: ${q.name}`, `Status 200 OK`);
      }

      // 7. VERIFY COMPLETE FARMER REMOVAL
      console.log('\n[7/7] Verifying Farmer Module Removal...');
      const farmerRouteRes = await fetch(`${baseUrl}/farmer/requests`);
      assert(farmerRouteRes.status === 404, 'Farmer API Route is 404 Not Found (Cleanly Removed)');

      // Summary
      console.log('\n====================================================');
      console.log(`TEST SUMMARY: ${passedTests} PASSED, ${failedTests} FAILED`);
      console.log('====================================================');

      // Cleanup test documents
      await User.deleteOne({ phoneNumber: testPhone });
      if (createdAppId) await Application.deleteOne({ _id: createdAppId });
      await Payment.deleteOne({ ticketNumber: payToken });

      server.close(() => {
        mongoose.connection.close();
        if (failedTests > 0) {
          process.exit(1);
        } else {
          console.log('\n✨ ALL PRODUCTION TESTS PASSED SUCCESSFULLY! APP IS PRODUCTION-READY.\n');
          process.exit(0);
        }
      });
    } catch (err) {
      console.error('Test Suite Exception:', err);
      server.close(() => {
        mongoose.connection.close();
        process.exit(1);
      });
    }
  });
}

runProductionTestSuite();
