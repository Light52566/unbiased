import { z } from 'zod';

import { cleanText, hasVisibleText } from './clean-text.ts';
import { LanguageTagSchema, TimestampSchema } from './common.ts';

/** Longest feedback text accepted, in characters. */
export const FEEDBACK_MAX_LENGTH = 2000;

/** Where the app runs (Expo's `Platform.OS` values the app ships on). */
export const FEEDBACK_PLATFORMS = ['ios', 'android', 'web'] as const;
export const FeedbackPlatformSchema = z.enum(FEEDBACK_PLATFORMS);
export type FeedbackPlatform = z.infer<typeof FeedbackPlatformSchema>;

/** What the app sends with POST /feedback. */
export const FeedbackInputSchema = z.object({
  /** What the reader wrote, cleaned (see cleanText) and trimmed; 1 to FEEDBACK_MAX_LENGTH characters. */
  text: z
    .string()
    .overwrite(cleanText)
    .trim()
    .min(1)
    .max(FEEDBACK_MAX_LENGTH)
    .refine(hasVisibleText, { message: 'text is blank' }),
  /** App version, e.g. `1.4.0` or `1.4.0 (52)`. */
  appVersion: z.string().overwrite(cleanText).trim().min(1).max(64),
  platform: FeedbackPlatformSchema,
  /** The app's UI language. */
  language: LanguageTagSchema,
});
export type FeedbackInput = z.infer<typeof FeedbackInputSchema>;

/** One stored message, as admins see it. */
export const FeedbackSchema = FeedbackInputSchema.extend({
  id: z.uuid(),
  /** The signed-in reader who sent it; null when sent without an account. */
  userId: z.string().nullable(),
  createdAt: TimestampSchema,
});
export type Feedback = z.infer<typeof FeedbackSchema>;

/** GET /admin/feedback: the newest messages first. */
export const FeedbackListSchema = z.object({ feedback: z.array(FeedbackSchema) });
