import { z } from 'zod';
import { THROUGHPUT_WINDOWS } from '../services/dashboard.service.js';
import { uuid } from './common.validator.js';

export const throughputSchema = {
  query: z.object({
    window: z.enum(Object.keys(THROUGHPUT_WINDOWS)).default('1h'),
  }),
};

/** `?queueIds=a,b,c` → de-duplicated UUID array (1–100, one list page). */
export const queueStatsSchema = {
  query: z.object({
    queueIds: z
      .string()
      .trim()
      .transform((value) => [...new Set(value.split(',').map((s) => s.trim()).filter(Boolean))])
      .pipe(z.array(uuid).min(1).max(100)),
  }),
};
