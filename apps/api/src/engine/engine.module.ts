import { Global, Module } from '@nestjs/common';
import { EngineClientService } from './engine.client';

@Global()
@Module({
  providers: [EngineClientService],
  exports: [EngineClientService],
})
export class EngineModule {}
