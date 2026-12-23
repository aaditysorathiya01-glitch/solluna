import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { ListingHealthService } from './listing-health.service';

@Controller('listing-health')
@CustomerOnly()
export class ListingHealthController {
  constructor(private readonly s: ListingHealthService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
}

@Controller('ops/clients/:orgId/listing-health')
@StaffOnly()
export class OpsListingHealthController {
  constructor(private readonly s: ListingHealthService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.runNow(u, o); }
}
