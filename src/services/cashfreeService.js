import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

// Ensure .env is loaded even if this module is evaluated before server.js initializes
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

class CashfreeService {
  get appId() {
    return process.env.CASHFREE_APP_ID?.trim() || '';
  }

  get secretKey() {
    return process.env.CASHFREE_SECRET_KEY?.trim() || '';
  }

  get env() {
    return process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox';
  }

  getCheckoutMode() {
    return this.env === 'production' ? 'production' : 'sandbox';
  }

  get apiVersion() {
    return process.env.CASHFREE_API_VERSION || '2023-08-01';
  }

  assertConfigured() {
    if (!this.appId || !this.secretKey) {
      const envLabel = this.env === 'production' ? 'production' : 'sandbox';
      throw new Error(
        `Cashfree ${envLabel} credentials are missing. Please configure CASHFREE_APP_ID and CASHFREE_SECRET_KEY.`
      );
    }
  }

  getBaseUrl() {
    return this.env === 'production'
      ? 'https://api.cashfree.com/pg'
      : 'https://sandbox.cashfree.com/pg';
  }

  getHeaders() {
    this.assertConfigured();
    return {
      'x-client-id': this.appId,
      'x-client-secret': this.secretKey,
      'x-api-version': this.apiVersion,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
  }

  /**
   * Create an order on Cashfree Payment Gateway
   */
  async createOrder({
    orderId,
    orderAmount,
    orderCurrency = 'INR',
    customerId,
    customerName,
    customerPhone,
    customerEmail,
    returnUrl,
    notifyUrl,
    orderNote = 'Wallet Top-up',
  }) {
    if (!this.appId || !this.secretKey) {
      throw new Error('Cashfree credentials are not configured.');
    }

    const payload = {
      order_id: orderId,
      order_amount: Number(orderAmount),
      order_currency: orderCurrency,
      customer_details: {
        customer_id: String(customerId || 'cust_' + Date.now()),
        customer_name: customerName || 'Valued Citizen',
        customer_phone: String(customerPhone || '9876543210').replace(/\D/g, '').slice(-10),
        customer_email: customerEmail || 'customer@esavai.in',
      },
      order_meta: {
        return_url: returnUrl || null,
        notify_url: notifyUrl || null,
      },
      order_note: orderNote,
    };

    const res = await fetch(`${this.getBaseUrl()}/orders`, {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify(payload),
    });

    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { message: rawText.slice(0, 300) };
    }

    if (!res.ok) {
      const msg = data.message || data.error || 'Failed to create Cashfree payment order';
      throw new Error(`Cashfree error (${res.status}): ${msg}`);
    }

    return data;
  }

  /**
   * Fetch order status from Cashfree
   */
  async getOrder(orderId) {
    const res = await fetch(`${this.getBaseUrl()}/orders/${orderId}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { message: rawText.slice(0, 300) };
    }

    if (!res.ok) {
      throw new Error(data.message || `Failed to fetch order ${orderId} from Cashfree`);
    }

    return data;
  }

  /**
   * Fetch payment attempts and details for an order
   */
  async getOrderPayments(orderId) {
    const res = await fetch(`${this.getBaseUrl()}/orders/${orderId}/payments`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { message: rawText.slice(0, 300) };
    }

    if (!res.ok) {
      throw new Error(data.message || `Failed to fetch payments for order ${orderId}`);
    }

    return data;
  }

  /**
   * Verify Cashfree Webhook Signature using raw request body
   * Cashfree algorithm: HMAC-SHA256(timestamp + rawBody, secretKey)
   */
  verifyWebhookSignature({ signature, rawBody, timestamp }) {
    if (!signature || !rawBody || !timestamp || !this.secretKey) {
      return false;
    }

    try {
      const data = `${timestamp}${rawBody}`;
      const generatedSignature = crypto
        .createHmac('sha256', this.secretKey)
        .update(data)
        .digest('base64');

      return crypto.timingSafeEqual(
        Buffer.from(signature, 'utf8'),
        Buffer.from(generatedSignature, 'utf8')
      );
    } catch (e) {
      return false;
    }
  }
}

export default new CashfreeService();
