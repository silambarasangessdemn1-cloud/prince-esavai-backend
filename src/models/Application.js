import mongoose from 'mongoose';

const documentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    url: { type: String, required: true },
    size: { type: String, default: '' },
    type: { type: String, default: '' },
  },
  { _id: false }
);

const applicationSchema = new mongoose.Schema(
  {
    tokenNumber: {
      type: String,
      required: [true, 'Token number is required'],
      unique: true,
      trim: true,
      index: true,
    },
    serviceId: {
      type: String,
      required: [true, 'Service ID is required'],
      trim: true,
      index: true,
    },
    serviceName: {
      type: String,
      required: [true, 'Service name is required'],
      trim: true,
    },
    category: {
      type: String,
      default: 'General',
      index: true,
    },
    applicantName: {
      type: String,
      required: [true, 'Applicant name is required'],
      trim: true,
    },
    applicantPhone: {
      type: String,
      required: [true, 'Applicant phone is required'],
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['Under Review', 'In Process', 'In Progress', 'Completed', 'Rejected', 'Pending', 'Pending Verification'],
      default: 'Under Review',
      index: true,
    },
    fee: {
      type: Number,
      default: 0,
      min: 0,
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletType: {
      type: String,
      default: 'payments',
    },
    paymentMethod: {
      type: String,
      default: 'Wallet',
    },
    paymentStatus: {
      type: String,
      enum: ['Pending Verification', 'Verified & Approved', 'Rejected', 'Success', 'Completed'],
      default: 'Pending Verification',
      index: true,
    },
    utrNumber: {
      type: String,
      default: '',
      trim: true,
    },
    upiIdUsed: {
      type: String,
      default: '',
    },
    paymentScreenshot: {
      type: String,
      default: '',
    },
    paymentDate: {
      type: Date,
      default: null,
    },
    documents: [documentSchema],
    details: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    remarks: {
      type: String,
      default: '',
    },
    ackNumber: {
      type: String,
      default: '',
      trim: true,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    verifiedBy: {
      type: String,
      default: '',
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

applicationSchema.index({ applicantPhone: 1, createdAt: -1 });
applicationSchema.index({ submittedBy: 1, createdAt: -1 });
applicationSchema.index({ status: 1, createdAt: -1 });
applicationSchema.index({ category: 1, createdAt: -1 });

const Application = mongoose.model('Application', applicationSchema);

export default Application;
