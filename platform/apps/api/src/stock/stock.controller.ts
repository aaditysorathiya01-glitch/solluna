import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { StockService } from './stock.service';

@Controller('stock')
@CustomerOnly()
export class StockController {
  constructor(private readonly s: StockService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
  @Get('returns') returns(@CurrentUser() u: AuthUser) { return this.s.returns(u); }
  @Get('return-reasons') returnReasons(@CurrentUser() u: AuthUser) { return this.s.returnReasons(u); }
  @Post('opening') @HttpCode(200) opening(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.setOpening(u, undefined, b); }
  @Post('items') add(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.addItem(u, undefined, b); }
  @Patch('items/:id') patch(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) { return this.s.patchItem(u, id, b); }
  @Patch('settings') settings(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.setSetting(u, undefined, b); }
  @Post('use-recommended') @HttpCode(200) useAll(@CurrentUser() u: AuthUser) { return this.s.useAllTips(u); }
  @Post('adjust') @HttpCode(200) adjust(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.adjust(u, undefined, b); }
}

@Controller('ops/clients/:orgId/stock')
@StaffOnly()
export class OpsStockController {
  constructor(private readonly s: StockService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Get('returns') returns(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.returns(u, o); }
  @Get('return-reasons') returnReasons(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.returnReasons(u, o); }
  @Post('opening') @HttpCode(200) opening(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.setOpening(u, o, b); }
  @Post('items') add(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.addItem(u, o, b); }
  @Patch('items/:id') patch(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) { return this.s.patchItem(u, id, b); }
  @Patch('settings') settings(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.setSetting(u, o, b); }
  @Post('use-recommended') @HttpCode(200) useAll(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.useAllTips(u, o); }
  @Post('adjust') @HttpCode(200) adjust(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.adjust(u, o, b); }
  /** The manager's purchase plan for an amount, read only (nothing is sent to the client). */
  @Get('plan') plan(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Query('budget') budget: string, @Query('months') months?: string) { return this.s.plan(u, o, Number(budget), Number(months ?? 2)); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.runNow(u, o, b); }
}
