import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const res = schema.safeParse(value);
  if (!res.success)
    throw new BadRequestException({ message: 'Invalid request', issues: res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
  return res.data;
}

export const ChannelSchema = z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']);
export const IdParam = z.coerce.number().int().positive();
