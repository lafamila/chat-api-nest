import {
  BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch,
  Post, Query, RawBodyRequest, Req, ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';
import { WebSessionService } from '../web/web-session.service';
import { verifyServiceEvent } from './catalog';
import { ServiceControlService } from './service-control.service';

@Controller()
export class ServiceControlController {
  constructor(private readonly sessions: WebSessionService, private readonly control: ServiceControlService) {}

  @Get('admin/services')
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: Request) {
    await this.sessions.requireAdmin(request);
    try {
      await this.control.sync();
    } catch (error) {
      if (error instanceof ServiceUnavailableException) return this.control.snapshot(true);
      throw error;
    }
    return this.control.snapshot();
  }

  @Post('admin/services/sync')
  @HttpCode(200)
  async sync(@Req() request: Request) {
    await this.sessions.requireAdmin(request);
    await this.control.sync();
    return this.control.snapshot();
  }

  @Patch('admin/services/:id')
  async save(@Req() request: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const actor = await this.sessions.requireAdmin(request);
    await this.control.update(id, body, actor);
    return this.control.snapshot();
  }

  @Get('admin/audit')
  @Header('Cache-Control', 'private, no-store')
  async audit(@Req() request: Request, @Query('limit') limit = '50') {
    await this.sessions.requireAdmin(request);
    if (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) throw new BadRequestException('Invalid limit');
    return this.control.audit(Number(limit));
  }

  @Post('webhooks/services')
  @HttpCode(204)
  async webhook(@Req() request: RawBodyRequest<Request>) {
    const event = verifyServiceEvent(request.rawBody, request.body,
      request.get('x-auth-webhook-id'), request.get('x-auth-webhook-timestamp'), request.get('x-auth-webhook-signature'));
    await this.control.receive(event);
  }
}
