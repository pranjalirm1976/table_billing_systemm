import { AwsClient } from 'aws4fetch';
import sharp from 'sharp';
import type { Config } from '../../config.ts';
import { AppError } from '../../http/errors.ts';
import { newToken } from '../../http/secrets.ts';

export type ImageStore = {
  save(path: string, image: Buffer): Promise<void>;
  url(path: string): string;
};

export function s3Images(config: Config): ImageStore {
  const client = new AwsClient({
    accessKeyId: config.IMAGE_S3_KEY_ID,
    secretAccessKey: config.IMAGE_S3_SECRET,
    region: config.IMAGE_S3_REGION,
    service: 's3',
    retries: 2,
  });
  return {
    async save(path, image) {
      const response = await client.fetch(`${config.IMAGE_S3_URL}/${path}`, {
        method: 'PUT',
        body: new Uint8Array(image),
        headers: {
          'Content-Type': 'image/webp',
          // Every upload has a new name, so browsers may keep it forever.
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Image storage answered ${response.status}: ${await response.text()}`);
    },
    url: (path) => `${config.IMAGE_PUBLIC_URL}/${path}`,
  };
}

/**
 * Draws the picture again, which limits its size and drops everything hidden in the
 * file: location of the phone, other formats, scripts.
 */
export async function storeDishImage(store: ImageStore, restaurantId: string, upload: Buffer): Promise<string> {
  const image = await sharp(upload, { limitInputPixels: 50_000_000 })
    .rotate() // as the phone was held
    .resize({ width: 800, height: 600, fit: 'cover', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer()
    .catch(() => {
      throw new AppError(400, 'NOT_AN_IMAGE', 'This file is not a picture we can read. Use JPEG, PNG or WebP.');
    });
  const path = `${restaurantId}/${newToken()}.webp`;
  await store.save(path, image);
  return path;
}

/** A dish may only point to a picture that its own restaurant uploaded. */
export const isOwnImage = (restaurantId: string, path: string) =>
  path.startsWith(`${restaurantId}/`) && /^[\w-]+\.webp$/.test(path.slice(restaurantId.length + 1));
