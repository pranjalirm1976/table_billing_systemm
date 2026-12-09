import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

export const newToken = () => randomBytes(32).toString('base64url');
/** 128 bits: impossible to guess, and short enough for a QR code that scans easily. */
export const newQrToken = () => randomBytes(16).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest();

// No 0/O, 1/I/L, or U: the code is read aloud across a noisy room.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const newEnrolmentCode = () =>
  Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

/** The pepper lives outside the database: a leaked backup alone cannot reveal PINs. */
const peppered = (pin: string, pepper: string) => createHmac('sha256', pepper).update(pin).digest('base64');
export const hashPin = (pin: string, pepper: string) => hash(peppered(pin, pepper));
export const checkPin = (stored: string, pin: string, pepper: string) => verify(stored, peppered(pin, pepper));
