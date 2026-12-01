import { Router } from 'express';
import { cancelJob, getJob, listAllJobs } from '../controllers/job.controller.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { validate } from '../middlewares/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { getJobSchema, listAllJobsSchema } from '../validators/job.validator.js';

const router = Router();

router.use(requireAuth);

router.get('/', validate(listAllJobsSchema), asyncHandler(listAllJobs));
router.get('/:jobId', validate(getJobSchema), asyncHandler(getJob));
router.post('/:jobId/cancel', validate(getJobSchema), asyncHandler(cancelJob));

export default router;
