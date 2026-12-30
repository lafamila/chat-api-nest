import {
  BadRequestException, Controller, Get, Header, HttpCode, HttpStatus, NotFoundException, Param,
  Post, Req, Res, ServiceUnavailableException, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { join } from 'node:path';
import { ExchangeRateLimitGuard } from '../common/rate-limit.guard';
import { WebOidcService } from './web-oidc.service';
import { WebSessionService } from './web-session.service';

const assetRoot = join(__dirname, '..', '..', 'public', 'chat');
export const webPaths = ['/', 'login', 'auth/callback', 'chat/:asset'];

function protect(response: Response) {
  response.set({
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; " +
      "img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
}

function notice(response: Response, status: number, title: string, reopen = false) {
  // Local constants only; never echo a provider error, code, state or an unverified return URL.
  return response.status(status).type('html').send(`<!doctype html><html lang="ko"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Chat</title><link rel="stylesheet" href="/chat/login.css"><link rel="icon" href="/chat/chat.svg">
    </head><body><main><img width="48" height="48" alt="" src="/chat/chat.svg">
    <h1>Chat</h1><p>${title}</p>${reopen ? '<a href="/">Chat 다시 열기</a>' : '<a href="/login">OhAuth 로그인</a>'}<a href="/login?switch=1">다른 계정으로 로그인</a>
    </main></body></html>`);
}

@Controller()
export class WebController {
  constructor(private readonly sessions: WebSessionService, private readonly oidc: WebOidcService) {}

  @Get()
  async home(@Req() request: Request, @Res() response: Response) {
    protect(response);
    try {
      await this.sessions.requirePage(request);
    } catch (error) {
      if (error instanceof UnauthorizedException) return response.redirect(302, '/login');
      throw error;
    }
    return response.sendFile('index.html', { root: assetRoot, cacheControl: false });
  }

  @Get('login')
  @UseGuards(ExchangeRateLimitGuard)
  async login(@Req() request: Request, @Res() response: Response) {
    protect(response);
    if (request.query.loggedOut === '1') return notice(response, 200, '로그아웃되었습니다.');
    if (request.query.expired === '1') return notice(response, 200, '세션이 변경되었거나 만료되었습니다.', true);
    try {
      return await this.oidc.start(response, request.query.switch === '1');
    } catch (error) {
      if (error instanceof ServiceUnavailableException) return notice(response, 503, '로그인 설정을 확인해 주세요.');
      throw error;
    }
  }

  @Get('auth/callback')
  async callback(@Req() request: Request, @Res() response: Response) {
    protect(response);
    try {
      const grant = await this.oidc.callback(request, response);
      await this.sessions.establish(grant, request, response);
      return response.redirect(303, '/');
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof BadRequestException) {
        return notice(response, 401, '로그인할 수 없습니다. 다시 시도해 주세요.');
      }
      if (error instanceof ServiceUnavailableException) return notice(response, 503, 'OhAuth에 연결할 수 없습니다.');
      throw error;
    }
  }

  @Get('chat/:asset')
  asset(@Param('asset') asset: string, @Res() response: Response) {
    if (!/^[a-z0-9][a-z0-9._-]*\.(?:js|mjs|css|svg|webp|png|woff2)$/.test(asset)) throw new NotFoundException();
    protect(response);
    response.set('Cross-Origin-Resource-Policy', 'same-origin');
    return response.sendFile(asset, { root: assetRoot, cacheControl: false });
  }

  @Get('web/me')
  @Header('Cache-Control', 'private, no-store')
  me(@Req() request: Request) {
    return this.sessions.me(request);
  }

  @Post('web/logout')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.sessions.logout(request, response);
  }
}
