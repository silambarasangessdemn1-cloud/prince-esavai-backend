import Payment from '../models/Payment.js';

/**
 * Submit payment details for an application to persist in MongoDB database
 */
export const submitPayment = async (req, res, next) => {
  try {
    const {
      ticketNumber,
      serviceId,
      serviceName,
      category = 'General',
      applicantName,
      applicantPhone,
      amount,
      utrNumber,
      upiIdUsed = 'jjesper143@oksbi',
      paymentScreenshot = '',
      paymentMethod = 'UPI QR',
      status = 'Pending Verification',
      notes = '',
    } = req.body;

    if (!ticketNumber || !serviceId || !serviceName || !applicantName || !applicantPhone || amount === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Required payment fields are missing (ticketNumber, serviceId, serviceName, applicantName, applicantPhone, amount)',
      });
    }

    // Check if payment already exists for this ticket or UTR
    let payment = await Payment.findOne({
      $or: [
        { ticketNumber: ticketNumber.trim() },
        ...(utrNumber ? [{ utrNumber: utrNumber.trim() }] : []),
      ],
    });

    if (payment) {
      payment.amount = Number(amount) || payment.amount;
      if (utrNumber) payment.utrNumber = utrNumber.trim();
      if (paymentScreenshot) payment.paymentScreenshot = paymentScreenshot;
      if (paymentMethod) payment.paymentMethod = paymentMethod;
      if (status) payment.status = status;
      await payment.save();
    } else {
      payment = await Payment.create({
        ticketNumber: ticketNumber.trim(),
        serviceId: serviceId.trim(),
        serviceName: serviceName.trim(),
        category,
        applicantName: applicantName.trim(),
        applicantPhone: applicantPhone.trim(),
        amount: Number(amount) || 0,
        utrNumber: (utrNumber || `UTR-${Date.now()}`).trim(),
        upiIdUsed,
        paymentScreenshot,
        paymentMethod,
        status: paymentMethod.toLowerCase().includes('wallet') ? 'Verified & Approved' : status,
        notes,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Payment record successfully saved in database',
      data: payment,
    });
  } catch (error) {
    next(error);
  }
};

export const getAllPayments = async (req, res, next) => {
  try {
    const { status, search, page = 1, limit = 50 } = req.query;

    const query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (search) {
      const regex = new RegExp(search, 'i');
      query.$or = [
        { ticketNumber: regex },
        { utrNumber: regex },
        { applicantName: regex },
        { applicantPhone: regex },
        { serviceName: regex },
      ];
    }

    const total = await Payment.countDocuments(query);
    const payments = await Payment.find(query)
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit));

    const pendingCount = await Payment.countDocuments({ status: 'Pending Verification' });
    const verifiedCount = await Payment.countDocuments({ status: 'Verified & Approved' });
    const rejectedCount = await Payment.countDocuments({ status: 'Rejected' });

    return res.status(200).json({
      success: true,
      data: {
        payments,
        stats: {
          total,
          pending: pendingCount,
          verified: verifiedCount,
          rejected: rejectedCount,
        },
        pagination: {
          page: Number(page),
          limit: Number(limit),
          pages: Math.ceil(total / Number(limit)),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const verifyPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, adminRemarks, verifiedBy = 'Admin' } = req.body;

    if (!['Verified & Approved', 'Rejected'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Status must be either "Verified & Approved" or "Rejected"',
      });
    }

    const payment = await Payment.findById(id);
    if (!payment) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found',
      });
    }

    payment.status = status;
    payment.verifiedBy = verifiedBy;
    payment.verifiedAt = new Date();
    if (adminRemarks) {
      payment.adminRemarks = adminRemarks;
      if (status === 'Rejected') {
        payment.rejectionReason = adminRemarks;
      }
    }

    await payment.save();

    return res.status(200).json({
      success: true,
      message: `Payment ${status === 'Verified & Approved' ? 'Approved & Verified' : 'Rejected'} successfully`,
      data: payment,
    });
  } catch (error) {
    next(error);
  }
};

