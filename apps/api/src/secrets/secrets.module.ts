import { Global, Module } from '@nestjs/common';
import { SecretStoreService } from './secret-store.service';

@Global()
@Module({
  providers: [SecretStoreService],
  exports: [SecretStoreService],
})
export class SecretsModule {}
