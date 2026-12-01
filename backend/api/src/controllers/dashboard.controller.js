import { dashboardService } from '../services/dashboard.service.js';

export const getDashboardSummary = async (req, res) => {
  const data = await dashboardService.summary({ userId: req.user.id });
  res.set('Cache-Control', 'no-store').status(200).json({ success: true, data });
};

export const getQueueStats = async (req, res) => {
  const data = await dashboardService.queueStats({ userId: req.user.id, queueIds: req.validated.query.queueIds });
  res.set('Cache-Control', 'no-store').status(200).json({ success: true, data });
};

export const getThroughput = async (req, res) => {
  const data = await dashboardService.throughput({ userId: req.user.id, window: req.validated.query.window });
  res.set('Cache-Control', 'no-store').status(200).json({ success: true, data });
};
