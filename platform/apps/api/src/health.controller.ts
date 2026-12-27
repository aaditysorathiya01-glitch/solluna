import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Public } from './auth/decorators';
import { PrismaService } from './common/prisma.service';
import { SkillsService } from './features/skills.service';
import { RazorpayClient } from './billing/razorpay.client';
import { config } from './common/config';

@Controller('health')
export class HealthController {
  constructor(private readonly db: PrismaService, private readonly skills: SkillsService, private readonly rzp: RazorpayClient) {}

  @Public() @Get()
  async health() {
    // Asked every few seconds by Render: it must not wake the database (free plan). A failing database shows here
    // because the site's own questions fail.
    if (this.db.failingSince && Date.now() - this.db.failingSince > 60_000) throw new ServiceUnavailableException('Database cannot be reached');
    return {
      ok: true,
      skillsLoaded: this.skills.list().length,
      payments: this.rzp.configured ? 'configured' : 'not_configured',
      connectorWebhook: config.connectorWebhookUrl ? 'configured' : 'not_configured',
    };
  }
}
