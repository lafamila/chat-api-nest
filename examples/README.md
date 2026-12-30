# Client Integration

Use this module from the repository, or include its shared SSE parser at `../public/chat/events.mjs` when packaging it separately.

`chat-client.mjs` works with browser/Node `fetch`. A service's backend exchanges its server-held auth access token at chat; the client receives only the returned opaque chat token. This module does not replace the service's existing login flow.

```js
import { ChatClient } from './chat-client.mjs';

const chat = new ChatClient({
  baseUrl: CHAT_PUBLIC_API_URL, // e.g. http://localhost:3044/api
  getSession: async () => {
    const response = await fetch(`${GAME_API_URL}/chat/session`, {
      method: 'POST',
      headers: { 'x-game-platform-session': gameSessionId },
    });
    if (!response.ok) throw new Error(`Chat login failed (${response.status})`);
    return response.json();
  },
});

const lifetime = new AbortController();
const consumeEvents = async () => {
  for await (const event of chat.events({
    signal: lifetime.signal,
    onConnect: async () => {
      // Reconcile durable state on first connection and every reconnect.
      // Refresh friends/requests; fetch message history using saved cursors.
      await refreshChatState(chat);
    },
  })) {
    handleChatEvent(event.type, event.data);
  }
};
consumeEvents().catch(showChatConnectionError);

// On logout or leaving the chat-enabled service:
lifetime.abort();
// Revoke the chat session before revoking the service session.
await chat.request('/session/current', { method: 'DELETE' });
```

Keep the chat token in memory and do not put it in URL query strings, logs, analytics, or shared application storage. Configure `CHAT_PUBLIC_API_URL` separately from a backend-only/internal address. CORS must allow the browser service's exact origin.

Use `chat.request('/path', { method, body, signal })` for the documented routes. Each API call automatically obtains/renews a chat session through `getSession`. HTTP 401 gets one renewal attempt; other errors are returned to the caller. Message sends are not blindly retried after a network error: resend with the **same** `clientMessageId` to prevent duplicate durable messages.

Public accounts use `{id, loginId: string | null, name}`. Social-only accounts have no local login ID: preserve `null`, display `name`, search by name, and key relationships by `id`. Do not substitute email/display aliases for `loginId`. Friend-request lists and conversation peers keep their names even when the ID is null. The game-platform bridge already accepts nullable IDs; this client preserves them unchanged.

The event generator reconnects with bounded backoff. It invokes `onConnect` on every connection because Redis pub/sub is not a message-history store. Cancel its `AbortController` when logging out or disposing a screen. Render message text as text, not HTML.

## Native Clients

Flutter can use its existing `HttpClient`/stream machinery; Swift can use `URLSession` bytes. Both send `Authorization: Bearer <chat token>` on REST and SSE requests and decode standard `event:`/`data:` frames separated by a blank line. Mobile suspension can disconnect the stream: reconnect and fetch durable state on resume. A chat token expires no later than its underlying auth access token; renew through the service BFF, never embed the OIDC client secret in the app.

The game-platform server's `/api/chat/session` is the reference bridge. Todo's FastAPI session owner and Body Lab's Nest session owner can implement the same bridge with their existing server-held access token. Their local/offline modes are not central-auth sessions and must not invent an account ID to enter chat.

## Service Extensions

Use service-scoped events for invitation notifications. Chat checks the accepted friendship and both users' visible presence in the sender's service. The receiving service still validates invitation ownership, expiry, role and game availability when the user accepts. Neither presence nor a notification payload is authorization to create/join a game.
