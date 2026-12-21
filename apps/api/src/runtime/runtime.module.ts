import { Global, Inject, Injectable, Module, type DynamicModule } from '@nestjs/common';
import { RUNTIME_CONFIG, type RuntimeConfig } from './runtime.config';

/** Provides the runtime configuration to every module via Nest DI. */
@Global()
@Module({})
export class RuntimeModule {
  static forRoot(config: RuntimeConfig): DynamicModule {
    return {
      module: RuntimeModule,
      providers: [{ provide: RUNTIME_CONFIG, useValue: config }],
      exports: [RUNTIME_CONFIG],
    };
  }
}

@Injectable()
export class RuntimeService {
  constructor(@Inject(RUNTIME_CONFIG) readonly config: RuntimeConfig) {}

  get env(): NodeJS.ProcessEnv {
    return this.config.env;
  }

  get dataDir(): string {
    return this.config.dataDir;
  }

  get layout() {
    return this.config.layout;
  }
}
