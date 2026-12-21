import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AllExceptionsFilter } from './common/api-error.filter';
import { RateLimitGuard } from './common/rate-limit.guard';
import { RuntimeModule } from './runtime/runtime.module';
import type { RuntimeConfig } from './runtime/runtime.config';
import { DatabaseModule } from './database/database.module';
import { ActivityModule } from './activity/activity.module';
import { ActivityController, NotificationsController } from './activity/activity.controller';
import { SecretsModule } from './secrets/secrets.module';
import { SecretsController } from './secrets/secrets.controller';
import { EngineModule } from './engine/engine.module';
import { DatabaseAdminModule } from './database-admin/database-admin.module';
import { AiModule } from './ai/ai.module';
import { JobsModule } from './jobs/jobs.module';
import { ApiTestingModule } from './api-testing/api-testing.module';
import { HealthController } from './health/health.controller';
import { SettingsModule } from './settings/settings.module';
import { ProjectsController } from './projects/projects.controller';
import { ProjectsService } from './projects/projects.service';
import { RepositoriesController } from './repositories/repositories.controller';
import { RepositoriesService } from './repositories/repositories.service';
import { SyncService } from './repositories/sync.service';
import { GitService } from './git/git.service';
import { GithubController } from './github/github.controller';
import { GithubService } from './github/github.service';
import { DevicesController } from './devices/devices.controller';
import { DevicesService } from './devices/devices.service';
import {
  QaAnalyticsController,
  RequirementsController,
  TestCasesController,
  TestPlansController,
  TestRunsController,
  TestSuitesController,
} from './qa/qa.controller';
import { RequirementsService } from './qa/requirements.service';
import { TestCasesService } from './qa/test-cases.service';
import { TestPlansService } from './qa/test-plans.service';
import { TestSuitesService } from './qa/test-suites.service';
import { TestRunsService } from './qa/test-runs.service';
import { QaAnalyticsService } from './qa/qa-analytics.service';
import { DefectsController } from './defects/defects.controller';
import { DefectsService } from './defects/defects.service';
import { EnvironmentsController } from './environments/environments.controller';
import { EnvironmentsService } from './environments/environments.service';
import { AttachmentsController } from './attachments/attachments.controller';
import { AttachmentsService } from './attachments/attachments.service';

@Module({})
export class AppModule {
  static forRoot(config: RuntimeConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        RuntimeModule.forRoot(config),
        DatabaseModule,
        ActivityModule,
        SecretsModule,
        SettingsModule,
        EngineModule,
        DatabaseAdminModule,
        AiModule,
        JobsModule,
        ApiTestingModule,
      ],
      controllers: [
        HealthController,
        ActivityController,
        NotificationsController,
        SecretsController,
        ProjectsController,
        RepositoriesController,
        GithubController,
        DevicesController,
        RequirementsController,
        TestCasesController,
        TestPlansController,
        TestSuitesController,
        TestRunsController,
        QaAnalyticsController,
        DefectsController,
        EnvironmentsController,
        AttachmentsController,
      ],
      providers: [
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        ProjectsService,
        GitService,
        RepositoriesService,
        SyncService,
        GithubService,
        DevicesService,
        RequirementsService,
        TestCasesService,
        TestPlansService,
        TestSuitesService,
        TestRunsService,
        QaAnalyticsService,
        DefectsService,
        EnvironmentsService,
        AttachmentsService,
      ],
    };
  }
}
