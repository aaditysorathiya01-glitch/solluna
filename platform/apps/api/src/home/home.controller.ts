import { Controller, Get, Param } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { HomeService } from './home.service';

@Controller('home')
@CustomerOnly()
export class HomeController {
  constructor(private readonly s: HomeService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
}

@Controller('ops/clients/:orgId/home')
@StaffOnly()
export class OpsHomeController {
  constructor(private readonly s: HomeService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
}
