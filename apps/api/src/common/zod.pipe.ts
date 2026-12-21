import { Injectable, type PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { zodToAppError } from './zod';

/**
 * Validates and transforms a value (body, query, param) with a Zod schema.
 * Usage: `@Body(new ZodPipe(CreateProjectSchema)) body: CreateProjectInput`.
 */
@Injectable()
export class ZodPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(
    private readonly schema: T,
    private readonly label?: string,
  ) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value);
    if (!result.success) throw zodToAppError(result.error, this.label);
    return result.data as z.infer<T>;
  }
}
