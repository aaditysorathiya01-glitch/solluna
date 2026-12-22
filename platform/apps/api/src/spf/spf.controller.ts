import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { SpfService } from './spf.service';

@Controller('spf/claims')
@CustomerOnly()
export class SpfController {
  constructor(private readonly s: SpfService) {}
  @Get() list(@CurrentUser() u: AuthUser) { return this.s.list(u); }
  @Post() create(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.create(u, undefined, b); }
}

@Controller('ops/clients/:orgId/spf/claims')
@StaffOnly()
export class OpsSpfController {
  constructor(private readonly s: SpfService) {}
  @Get() list(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.list(u, o); }
  @Post() create(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.create(u, o, b); }
  @Post('dry') @HttpCode(200) dry(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.dryRun(u, o, b); }
  @Post('refresh') @HttpCode(200) refresh(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.refreshNow(u, o); }
}
