import { Router } from 'express';
import { getDashboardSummary, getQueueStats, getThroughput } from '../controllers/dashboard.controller.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { validate } from '../middlewares/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { queueStatsSchema, throughputSchema } from '../validators/dashboard.validator.js';

const router = Router();

router.use(requireAuth);

router.get('/summary', asyncHandler(getDashboardSummary));
router.get('/queue-stats', validate(queueStatsSchema), asyncHandler(getQueueStats));
router.get('/throughput', validate(throughputSchema), asyncHandler(getThroughput));

export default router;
