// The spec's error codes, by status. AppError refuses a code that is not listed for its status,
// so a typo cannot ship. Every non-2xx body is {"error":{"code","message"}}.
export const ERROR_CODES = {
  400: ['validation_error', 'invalid_local_time', 'invalid_card', 'max_per_order_exceeded', 'unsupported_media_type', 'team_too_deep', 'team_cycle', 'invalid_promo_code'],
  401: ['unauthenticated'],
  402: ['payment_declined'],
  403: ['forbidden'],
  404: ['not_found'],
  409: [
    'email_taken', 'slug_taken', 'already_member', 'last_owner', 'no_ticket_types', 'event_cancelled',
    'quantity_below_sold', 'sold_out', 'sales_closed', 'idempotency_conflict', 'invalid_order_state',
    'already_refunded', 'ticket_checked_in', 'not_sold_out', 'already_on_waitlist', 'already_checked_in', 'ticket_void',
    'team_not_empty', 'promo_code_taken', 'promo_code_exhausted', 'promo_code_already_used', 'max_redemptions_below_used',
    'seat_unavailable', 'transfer_closed', 'transfer_limit_reached',
  ],
  413: ['payload_too_large'],
  429: ['rate_limited'],
  500: ['internal_error'],
  503: ['unavailable'],
} as const;

type Codes = typeof ERROR_CODES;
export type Status = keyof Codes;
export type ErrorCode = Codes[Status][number];

export class AppError extends Error {
  status: number;
  code: ErrorCode;
  constructor(status: Status, code: ErrorCode, message: string) {
    super(message);
    if (!(ERROR_CODES[status] as readonly string[]).includes(code)) throw new Error('bad error code for status');
    this.status = status;
    this.code = code;
  }
}

export const err = (status: Status, code: ErrorCode, message: string) => new AppError(status, code, message);
// One fixed message per kind: no oracle between "missing" and "not yours".
export const notFound = () => new AppError(404, 'not_found', 'Resource not found');
export const forbidden = () => new AppError(403, 'forbidden', 'Forbidden');
export const unauthenticated = () => new AppError(401, 'unauthenticated', 'Authentication required');
export const validation = (message = 'Invalid request') => new AppError(400, 'validation_error', message);
export const conflict = (code: Codes[409][number], message: string) => new AppError(409, code, message);

export const errorBody = (code: string, message: string) => ({ error: { code, message } });
