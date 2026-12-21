import { Module } from '@nestjs/common';
import { AI_PROVIDER, GroqProvider } from './ai-provider';
import { AiContextService } from './ai-context.service';
import { AiService } from './ai.service';
import { AiController } from './ai.controller';
import { OsmLocalModelService } from './osm-local-model.service';

@Module({
  controllers: [AiController],
  providers: [
    { provide: AI_PROVIDER, useClass: GroqProvider },
    AiContextService,
    OsmLocalModelService,
    AiService,
  ],
  exports: [AiService, OsmLocalModelService],
})
export class AiModule {}
