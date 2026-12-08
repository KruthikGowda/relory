import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
export const operatorProfileSchema = z
  .object({
    organization_id: uuid,
    subject_id: uuid,
    display_name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((value) =>
        Array.from(value).every((char) => {
          const code = char.codePointAt(0)!;
          return code >= 32 && code !== 127;
        }),
      ),
    username: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/),
    identity_provider: z.enum(['local', 'gitlab']).default('local'),
    provider_host: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(253)
      .regex(/^[a-z0-9][a-z0-9.-]*$/)
      .optional(),
    provider_user_id: z
      .string()
      .regex(/^[0-9]{1,64}$/)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.identity_provider === 'gitlab' && !value.provider_host)
      ctx.addIssue({ code: 'custom', message: 'GitLab host required' });
    if (value.identity_provider === 'local' && (value.provider_host || value.provider_user_id))
      ctx.addIssue({ code: 'custom', message: 'Local identifiers cannot claim GitLab fields' });
  });
