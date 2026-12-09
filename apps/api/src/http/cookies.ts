import type { FastifyReply } from 'fastify';
import type { Config } from '../config.ts';

export const COOKIES = {
  session: 'pos_session',
  device: 'pos_device',
  guest: 'guest_session',
  platform: 'admin_session',
} as const;
export const DEVICE_COOKIE_SECONDS = 400 * 86_400; // the longest browsers allow

const options = (config: Config) =>
  ({ path: '/', httpOnly: true, sameSite: 'lax', secure: config.NODE_ENV === 'production' }) as const;

export function setCookie(
  reply: FastifyReply,
  config: Config,
  name: keyof typeof COOKIES,
  value: string,
  maxAge: number,
) {
  reply.setCookie(COOKIES[name], value, { ...options(config), maxAge });
}

export function clearCookie(reply: FastifyReply, config: Config, name: keyof typeof COOKIES) {
  reply.clearCookie(COOKIES[name], options(config));
}
