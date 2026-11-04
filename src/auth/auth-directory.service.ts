import { BadGatewayException, Injectable } from '@nestjs/common';
import { env, intEnv } from '../config/env';
import { DatabaseService } from '../database/database.service';

interface DirectoryAccount {
  id: string;
  loginId: string | null;
  name: string;
  status?: string;
}

@Injectable()
export class AuthDirectoryService {
  constructor(private readonly db: DatabaseService) {}

  configured(): boolean {
    return Boolean(
      process.env.AUTH_SERVICE_KEY?.trim()
      && process.env.AUTH_SERVICE_KEY_ID?.trim()
      && process.env.AUTH_SERVICE_SECRET?.trim(),
    );
  }

  async importExact(selector: { loginId?: string; name?: string }): Promise<void> {
    if (!this.configured()) {
      return;
    }
    const exactMatch = selector.loginId !== undefined ? 'loginId' : 'name';
    const query = selector.loginId ?? selector.name ?? '';
    const url = new URL('/api/internal/service-accounts/search', env('AUTH_API_BASE_URL', env('AUTH_ISSUER_URL', 'http://localhost:3032')));
    url.searchParams.set('serviceKey', env('AUTH_SERVICE_KEY', 'chat'));
    url.searchParams.set('q', query);
    url.searchParams.set('exactMatch', exactMatch);

    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'error',
        headers: {
          'x-auth-service-key-id': env('AUTH_SERVICE_KEY_ID'),
          'x-auth-service-secret': env('AUTH_SERVICE_SECRET'),
        },
        signal: AbortSignal.timeout(intEnv('AUTH_HTTP_TIMEOUT_MS', 5000)),
      });
    } catch (error) {
      throw new BadGatewayException(`Auth directory unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new BadGatewayException(`Auth directory returned ${response.status}`);
    }
    const payload: unknown = await response.json().catch(() => {
      throw new BadGatewayException('Auth directory returned an invalid payload');
    });
    if (!Array.isArray(payload)) {
      throw new BadGatewayException('Auth directory returned an invalid payload');
    }
    const accounts = payload.filter((candidate): candidate is DirectoryAccount => {
      if (!candidate || typeof candidate !== 'object') {
        return false;
      }
      const row = candidate as Record<string, unknown>;
      return typeof row.id === 'string'
        && (row.loginId === null || (typeof row.loginId === 'string' && Boolean(row.loginId.trim())))
        && typeof row.name === 'string'
        && (row.status === undefined || row.status === 'active')
        && (exactMatch === 'loginId'
          ? typeof row.loginId === 'string' && row.loginId.toLowerCase() === query.toLowerCase()
          : row.name.toLowerCase() === query.toLowerCase());
    });
    for (const account of accounts.slice(0, 20)) {
      await this.db.query(
        `INSERT INTO chat_accounts (account_id, login_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE
         SET login_id = EXCLUDED.login_id, name = EXCLUDED.name, updated_at = now()`,
        [account.id, account.loginId, account.name],
      );
    }
  }
}
