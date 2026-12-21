import { Module } from '@nestjs/common';
import { ApiTestingModule } from '../api-testing/api-testing.module';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';

@Module({
  imports: [ApiTestingModule],
  controllers: [JobsController],
  providers: [JobsService],
  exports: [JobsService],
})
export class JobsModule {}
