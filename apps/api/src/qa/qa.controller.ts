import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  PrioritySchema,
  RequirementCreateInputSchema,
  RequirementStatusSchema,
  RequirementUpdateInputSchema,
  TestCaseCreateInputSchema,
  TestCaseListQuerySchema,
  TestCaseUpdateInputSchema,
  TestPlanCreateInputSchema,
  TestPlanStatusSchema,
  TestPlanUpdateInputSchema,
  TestResultUpdateInputSchema,
  TestRunCompleteInputSchema,
  TestRunCreateInputSchema,
  TestRunListQuerySchema,
  TestRunUpdateInputSchema,
  TestSuiteCasesInputSchema,
  TestSuiteCreateInputSchema,
  TestSuiteUpdateInputSchema,
  type RequirementCreateInput,
  type RequirementUpdateInput,
  type TestCaseCreateInput,
  type TestCaseListQuery,
  type TestCaseUpdateInput,
  type TestPlanCreateInput,
  type TestPlanUpdateInput,
  type TestResultUpdateInput,
  type TestRunCompleteInput,
  type TestRunCreateInput,
  type TestRunListQuery,
  type TestRunUpdateInput,
  type TestSuiteCasesInput,
  type TestSuiteCreateInput,
  type TestSuiteUpdateInput,
} from '@nexora/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { RequirementsService } from './requirements.service';
import { TestCasesService } from './test-cases.service';
import { TestPlansService } from './test-plans.service';
import { TestSuitesService } from './test-suites.service';
import { TestRunsService } from './test-runs.service';
import { QaAnalyticsService } from './qa-analytics.service';

const RequirementListQuerySchema = z.object({
  projectId: z.string().optional(),
  status: RequirementStatusSchema.optional(),
  priority: PrioritySchema.optional(),
  search: z.string().optional(),
});
type RequirementListQuery = z.infer<typeof RequirementListQuerySchema>;

const PlanListQuerySchema = z.object({
  projectId: z.string().optional(),
  status: TestPlanStatusSchema.optional(),
  search: z.string().optional(),
});
type PlanListQuery = z.infer<typeof PlanListQuerySchema>;

const SuiteListQuerySchema = z.object({ projectId: z.string().optional(), search: z.string().optional() });
type SuiteListQuery = z.infer<typeof SuiteListQuerySchema>;

const TraceabilityQuerySchema = z.object({ projectId: z.string().optional() });
const ReportQuerySchema = z.object({
  projectId: z.string().optional(),
  planId: z.string().optional(),
  periodDays: z.coerce.number().int().min(1).max(365).optional(),
});

@Controller('qa/requirements')
export class RequirementsController {
  constructor(private readonly requirements: RequirementsService) {}

  @Get()
  list(@Query(new ZodPipe(RequirementListQuerySchema, 'Invalid requirement filters')) query: RequirementListQuery) {
    return this.requirements.list({ ...query, projectId: query.projectId || undefined, search: query.search || undefined });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.requirements.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(RequirementCreateInputSchema, 'Invalid requirement')) body: RequirementCreateInput) {
    return this.requirements.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(RequirementUpdateInputSchema, 'Invalid requirement update')) body: RequirementUpdateInput) {
    return this.requirements.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.requirements.remove(id, parseConfirmFlag(confirm));
  }
}

@Controller('qa/test-cases')
export class TestCasesController {
  constructor(private readonly testCases: TestCasesService) {}

  @Get()
  list(@Query(new ZodPipe(TestCaseListQuerySchema, 'Invalid test case filters')) query: TestCaseListQuery) {
    return this.testCases.list(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.testCases.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(TestCaseCreateInputSchema, 'Invalid test case')) body: TestCaseCreateInput) {
    return this.testCases.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(TestCaseUpdateInputSchema, 'Invalid test case update')) body: TestCaseUpdateInput) {
    return this.testCases.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.testCases.remove(id, parseConfirmFlag(confirm));
  }
}

@Controller('qa/test-plans')
export class TestPlansController {
  constructor(private readonly testPlans: TestPlansService) {}

  @Get()
  list(@Query(new ZodPipe(PlanListQuerySchema, 'Invalid test plan filters')) query: PlanListQuery) {
    return this.testPlans.list({ projectId: query.projectId || undefined, status: query.status, search: query.search || undefined });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.testPlans.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(TestPlanCreateInputSchema, 'Invalid test plan')) body: TestPlanCreateInput) {
    return this.testPlans.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(TestPlanUpdateInputSchema, 'Invalid test plan update')) body: TestPlanUpdateInput) {
    return this.testPlans.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.testPlans.remove(id, parseConfirmFlag(confirm));
  }
}

@Controller('qa/test-suites')
export class TestSuitesController {
  constructor(private readonly testSuites: TestSuitesService) {}

  @Get()
  list(@Query(new ZodPipe(SuiteListQuerySchema, 'Invalid test suite filters')) query: SuiteListQuery) {
    return this.testSuites.list({ projectId: query.projectId || undefined, search: query.search || undefined });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.testSuites.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(TestSuiteCreateInputSchema, 'Invalid test suite')) body: TestSuiteCreateInput) {
    return this.testSuites.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(TestSuiteUpdateInputSchema, 'Invalid test suite update')) body: TestSuiteUpdateInput) {
    return this.testSuites.update(id, body);
  }

  @Post(':id/cases')
  updateCases(@Param('id') id: string, @Body(new ZodPipe(TestSuiteCasesInputSchema, 'Invalid suite cases update')) body: TestSuiteCasesInput) {
    return this.testSuites.updateCases(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.testSuites.remove(id, parseConfirmFlag(confirm));
  }
}

@Controller('qa/runs')
export class TestRunsController {
  constructor(private readonly testRuns: TestRunsService) {}

  @Get()
  list(@Query(new ZodPipe(TestRunListQuerySchema, 'Invalid test run filters')) query: TestRunListQuery) {
    return this.testRuns.list(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.testRuns.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(TestRunCreateInputSchema, 'Invalid test run')) body: TestRunCreateInput) {
    return this.testRuns.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(TestRunUpdateInputSchema, 'Invalid test run update')) body: TestRunUpdateInput) {
    return this.testRuns.update(id, body);
  }

  @Put(':id/results/:testCaseId')
  setResult(
    @Param('id') id: string,
    @Param('testCaseId') testCaseId: string,
    @Body(new ZodPipe(TestResultUpdateInputSchema, 'Invalid test result')) body: TestResultUpdateInput,
  ) {
    return this.testRuns.setResult(id, testCaseId, body);
  }

  @Post(':id/complete')
  complete(@Param('id') id: string, @Body(new ZodPipe(TestRunCompleteInputSchema, 'Invalid completion request')) body: TestRunCompleteInput) {
    return this.testRuns.complete(id, body ?? {});
  }

  @Post(':id/abort')
  abort(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.testRuns.abort(id, parseConfirmFlag(confirm));
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.testRuns.remove(id, parseConfirmFlag(confirm));
  }
}

@Controller('qa')
export class QaAnalyticsController {
  constructor(private readonly analytics: QaAnalyticsService) {}

  @Get('traceability')
  traceability(@Query(new ZodPipe(TraceabilityQuerySchema, 'Invalid traceability query')) query: { projectId?: string }) {
    return this.analytics.traceability(query.projectId || null);
  }

  @Get('reports')
  report(@Query(new ZodPipe(ReportQuerySchema, 'Invalid report query')) query: { projectId?: string; planId?: string; periodDays?: number }) {
    return this.analytics.report({ projectId: query.projectId || null, planId: query.planId || null, periodDays: query.periodDays });
  }
}
