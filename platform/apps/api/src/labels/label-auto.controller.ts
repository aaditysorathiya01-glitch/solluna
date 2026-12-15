import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { LabelAutoService } from './label-auto.service';

@Controller('labels/auto')
@CustomerOnly()
export class LabelAutoController {
  constructor(private readonly s: LabelAutoService) {}
  @Get() get(@CurrentUser() u: AuthUser) { return this.s.get(u); }
  @Put() save(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.save(u, b); }
}

@Controller('ops/clients/:orgId/labels/auto')
@StaffOnly()
export class OpsLabelAutoController {
  constructor(private readonly s: LabelAutoService) {}
  @Get() get(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.get(u, o); }
  @Put() save(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.save(u, b, o); }
  @Post('stop') @HttpCode(200) stop(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.stopToday(u, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Query('dry') dry?: string, @Query('reprint') reprint?: string) { return this.s.runNow(u, o, dry === '1' || dry === 'true', reprint === '1'); }
}
