import express from 'express';
import {
  createApplication,
  getApplications,
  getApplicationById,
  updateApplicationStatus,
  getApplicationStats,
} from '../controllers/applicationController.js';
import { optionalProtect } from '../middleware/authMiddleware.js';

const router = express.Router();

router.post('/', optionalProtect, createApplication);
router.get('/', optionalProtect, getApplications);
router.get('/stats/overview', optionalProtect, getApplicationStats);
router.get('/:identifier', optionalProtect, getApplicationById);
router.patch('/:id/status', optionalProtect, updateApplicationStatus);

export default router;
