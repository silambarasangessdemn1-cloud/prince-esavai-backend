import Application from '../models/Application.js';
import Payment from '../models/Payment.js';

/**
 * @desc    Submit a new service application to MongoDB
 * @route   POST /api/applications
 * @access  Public / Protected (Associates with user if authenticated)
 */
export const createApplication = async (req, res, next) => {
  try {
    const {
      tokenNumber,
      serviceId,
      serviceName,
      category = 'General',
      applicantName,
      applicantPhone,
      mobile,
      fee = 0,
      paidAmount = 0,
      walletType = 'payments',
      paymentMethod = 'Wallet',
      paymentStatus = 'Pending Verification',
      utrNumber = '',
      upiIdUsed = '',
      paymentScreenshot = '',
      documents = [],
      details = {},
      remarks = '',
      status = 'Under Review',
    } = req.body;

    const phone = (applicantPhone || mobile || '').trim();

    if (!serviceId || !serviceName || !applicantName || !phone) {
      return res.status(400).json({
        success: false,
        message: 'Required fields missing: serviceId, serviceName, applicantName, and applicantPhone are required',
      });
    }

    // Generate unique token number if not provided
    let finalToken = tokenNumber ? tokenNumber.trim() : '';
    if (!finalToken) {
      const prefix = serviceId.includes('ration')
        ? 'RC-TN'
        : serviceId.includes('aadhaar')
        ? 'UID-TN'
        : serviceId.includes('pan')
        ? 'PAN-TN'
        : serviceId.includes('voter')
        ? 'VOT-TN'
        : serviceId.includes('driving')
        ? 'DL-TN'
        : serviceId.includes('vehicle')
        ? 'VAH-TN'
        : serviceId.includes('can')
        ? 'CAN-TN'
        : 'APP-TN';

      finalToken = `${prefix}-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;
    }

    // Check if token already exists to prevent duplicate key error
    let existing = await Application.findOne({ tokenNumber: finalToken });
    if (existing) {
      finalToken = `${finalToken}-${Math.floor(100 + Math.random() * 900)}`;
    }

    // Determine user ID if authenticated
    let userId = null;
    if (req.user && req.user._id && String(req.user._id) !== '65e000000000000000000001') {
      userId = req.user._id;
    }

    const application = await Application.create({
      tokenNumber: finalToken,
      serviceId,
      serviceName,
      category,
      applicantName: applicantName.trim(),
      applicantPhone: phone,
      status: status || 'Under Review',
      fee: Number(fee) || Number(paidAmount) || 0,
      paidAmount: Number(paidAmount) || Number(fee) || 0,
      walletType,
      paymentMethod,
      paymentStatus:
        paymentStatus ||
        (paymentMethod.toLowerCase().includes('wallet')
          ? 'Verified & Approved'
          : 'Pending Verification'),
      utrNumber,
      upiIdUsed,
      paymentScreenshot,
      paymentDate: new Date(),
      documents,
      details,
      remarks,
      submittedBy: userId,
    });

    // Automatically record payment in Payment collection for centralized accounting
    if (Number(paidAmount) > 0 || utrNumber) {
      try {
        await Payment.create({
          ticketNumber: finalToken,
          serviceId,
          serviceName,
          category,
          applicantName: applicantName.trim(),
          applicantPhone: phone,
          amount: Number(paidAmount) || Number(fee) || 0,
          utrNumber: utrNumber || `WAL-${Date.now()}`,
          upiIdUsed: upiIdUsed || 'wallet_debit',
          paymentScreenshot,
          paymentMethod,
          status: paymentMethod.toLowerCase().includes('wallet')
            ? 'Verified & Approved'
            : 'Pending Verification',
          notes: `Automated payment log for ${finalToken}`,
        });
      } catch (payErr) {
        console.warn('Payment record link warning:', payErr.message);
      }
    }

    return res.status(201).json({
      success: true,
      message: 'Service application successfully recorded in database',
      data: application,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get all applications (User sees their own, Admin with scope=all sees all)
 * @route   GET /api/applications
 * @access  Public / Protected
 */
export const getApplications = async (req, res, next) => {
  try {
    const {
      scope,
      status,
      category,
      serviceId,
      search,
      phone,
      page = 1,
      limit = 100,
    } = req.query;

    const filter = {};

    const isAdmin = req.user?.role === 'admin' || scope === 'all';

    if (!isAdmin) {
      // Citizen scope: filter by submittedBy or phone number
      const orConditions = [];
      if (req.user && req.user._id && String(req.user._id) !== '65e000000000000000000001') {
        orConditions.push({ submittedBy: req.user._id });
      }
      if (req.user?.phoneNumber) {
        orConditions.push({ applicantPhone: req.user.phoneNumber });
      }
      if (phone) {
        orConditions.push({ applicantPhone: String(phone).trim() });
      }

      if (orConditions.length > 0) {
        filter.$or = orConditions;
      }
    } else if (phone) {
      filter.applicantPhone = String(phone).trim();
    }

    if (status && status !== 'all' && status !== 'All') {
      if (status.includes(',')) {
        filter.status = { $in: status.split(',').map((s) => s.trim()) };
      } else {
        filter.status = status.trim();
      }
    }

    if (category && category !== 'all' && category !== 'All') {
      filter.category = new RegExp(category.trim(), 'i');
    }

    if (serviceId) {
      filter.serviceId = serviceId.trim();
    }

    if (search) {
      const regex = new RegExp(search.trim(), 'i');
      filter.$or = [
        { tokenNumber: regex },
        { applicantName: regex },
        { applicantPhone: regex },
        { serviceName: regex },
        { ackNumber: regex },
        { utrNumber: regex },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10));
    const pageSize = Math.min(200, Math.max(1, parseInt(limit, 10)));
    const skip = (pageNum - 1) * pageSize;

    const [applications, total] = await Promise.all([
      Application.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize)
        .populate('submittedBy', 'username phoneNumber'),
      Application.countDocuments(filter),
    ]);

    // Additional KPI summary
    const completedCount = await Application.countDocuments({ ...filter, status: 'Completed' });
    const inProcessCount = await Application.countDocuments({ ...filter, status: 'In Process' });
    const pendingCount = await Application.countDocuments({
      ...filter,
      status: { $in: ['Under Review', 'Pending'] },
    });
    const rejectedCount = await Application.countDocuments({ ...filter, status: 'Rejected' });

    return res.status(200).json({
      success: true,
      data: applications,
      meta: {
        total,
        page: pageNum,
        limit: pageSize,
        totalPages: Math.ceil(total / pageSize),
        stats: {
          total,
          completed: completedCount,
          inProcess: inProcessCount,
          pending: pendingCount,
          rejected: rejectedCount,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get single application by MongoDB ID, tokenNumber, or ackNumber
 * @route   GET /api/applications/:identifier
 * @access  Public / Protected
 */
export const getApplicationById = async (req, res, next) => {
  try {
    const { identifier } = req.params;

    let app = null;
    if (identifier.length === 24 && /^[0-9a-fA-F]+$/.test(identifier)) {
      app = await Application.findById(identifier).populate('submittedBy', 'username phoneNumber');
    }

    if (!app) {
      app = await Application.findOne({
        $or: [
          { tokenNumber: identifier.trim() },
          { ackNumber: identifier.trim() },
          { utrNumber: identifier.trim() },
        ],
      }).populate('submittedBy', 'username phoneNumber');
    }

    if (!app) {
      return res.status(404).json({
        success: false,
        message: `Application not found for identifier: ${identifier}`,
      });
    }

    return res.status(200).json({
      success: true,
      data: app,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Admin: Update status, remarks, or official acknowledgement number in database
 * @route   PATCH /api/applications/:id/status
 * @access  Protected (Admin / Operator)
 */
export const updateApplicationStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      status,
      remarks,
      ackNumber,
      verifiedBy = 'Admin',
      rejectionReason,
    } = req.body;

    const validStatuses = ['Under Review', 'In Process', 'Completed', 'Rejected', 'Pending'];
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${validStatuses.join(', ')}`,
      });
    }

    let app = null;
    if (id.length === 24 && /^[0-9a-fA-F]+$/.test(id)) {
      app = await Application.findById(id);
    }
    if (!app) {
      app = await Application.findOne({
        $or: [{ tokenNumber: id.trim() }, { ackNumber: id.trim() }],
      });
    }

    if (!app) {
      return res.status(404).json({
        success: false,
        message: 'Application record not found in database',
      });
    }

    if (status) {
      app.status = status;
      if (status === 'Completed' || status === 'In Process') {
        app.paymentStatus = 'Verified & Approved';
      } else if (status === 'Rejected') {
        app.paymentStatus = 'Rejected';
      }
    }

    if (remarks !== undefined) app.remarks = remarks;
    if (ackNumber !== undefined) app.ackNumber = ackNumber.trim();
    if (rejectionReason !== undefined) app.rejectionReason = rejectionReason;
    app.verifiedBy = verifiedBy;
    app.verifiedAt = new Date();

    await app.save();

    // Also update linked Payment record if it exists
    try {
      const linkedPayment = await Payment.findOne({ ticketNumber: app.tokenNumber });
      if (linkedPayment) {
        if (app.paymentStatus) linkedPayment.status = app.paymentStatus;
        if (remarks) linkedPayment.adminRemarks = remarks;
        linkedPayment.verifiedBy = verifiedBy;
        linkedPayment.verifiedAt = new Date();
        await linkedPayment.save();
      }
    } catch {}

    return res.status(200).json({
      success: true,
      message: 'Application status successfully updated in database',
      data: app,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * @desc    Get aggregate statistics across all applications
 * @route   GET /api/applications/stats/overview
 * @access  Protected (Admin / Operator)
 */
export const getApplicationStats = async (req, res, next) => {
  try {
    const [
      total,
      completed,
      inProcess,
      underReview,
      rejected,
      revenueResult,
      categoryStats,
    ] = await Promise.all([
      Application.countDocuments(),
      Application.countDocuments({ status: 'Completed' }),
      Application.countDocuments({ status: 'In Process' }),
      Application.countDocuments({ status: { $in: ['Under Review', 'Pending'] } }),
      Application.countDocuments({ status: 'Rejected' }),
      Application.aggregate([
        {
          $match: {
            status: { $in: ['Completed', 'In Process', 'Under Review'] },
          },
        },
        {
          $group: {
            _id: null,
            totalEarnings: { $sum: '$fee' },
          },
        },
      ]),
      Application.aggregate([
        {
          $group: {
            _id: '$category',
            count: { $sum: 1 },
            earnings: { $sum: '$fee' },
          },
        },
      ]),
    ]);

    const totalEarnings = revenueResult[0]?.totalEarnings || 0;

    return res.status(200).json({
      success: true,
      data: {
        total,
        completed,
        inProcess,
        underReview,
        rejected,
        totalEarnings,
        categoryStats,
      },
    });
  } catch (error) {
    next(error);
  }
};
