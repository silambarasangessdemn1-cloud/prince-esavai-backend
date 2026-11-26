import mongoose from 'mongoose';

const cashfreeOrderSchema = new mongoose.Schema(
  {
    orderId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    cfOrderId: {
      type: String,
      default: '',
      trim: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    orderAmount: {
      type: Number,
      required: true,
      min: [1, 'Order amount must be at least 1 INR'],
    },
    orderCurrency: {
      type: String,
      default: 'INR',
    },
    paymentSessionId: {
      type: String,
      default: '',
    },
    orderStatus: {
      type: String,
      enum: ['ACTIVE', 'PAID', 'EXPIRED', 'FAILED', 'TERMINATED'],
      default: 'ACTIVE',
      index: true,
    },
    paymentStatus: {
      type: String,
      default: 'PENDING',
    },
    cfPaymentId: {
      type: String,
      default: '',
    },
    paymentMethod: {
      type: String,
      default: '',
    },
    walletCredited: {
      type: Boolean,
      default: false,
      index: true,
    },
    creditedAt: {
      type: Date,
      default: null,
    },
    customerDetails: {
      customerId: { type: String, default: '' },
      name: { type: String, default: '' },
      phone: { type: String, default: '' },
      email: { type: String, default: '' },
    },
    webhookReceived: {
      type: Boolean,
      default: false,
    },
    webhookData: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

cashfreeOrderSchema.index({ userId: 1, createdAt: -1 });

const CashfreeOrder = mongoose.model('CashfreeOrder', cashfreeOrderSchema);

export default CashfreeOrder;
