import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const DEFAULT_URL_SECONDS = 60;

export type PhotoBucketConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
};

export type StoredPhoto = {
  key: string;
  lastModified: Date;
};

export type PhotoStorage = {
  putPhoto: (key: string, body: Buffer, contentType: string) => Promise<void>;
  getSignedPhotoUrl: (key: string, expiresInSeconds?: number) => Promise<string>;
  deletePhoto: (key: string) => Promise<void>;
  listPhotos: () => Promise<StoredPhoto[]>;
};

/**
 * WHY: MinIO on localhost only answers path-style URLs. AWS virtual-host URLs put the
 * bucket in the hostname, and forcing path style there would sign the wrong address.
 * A custom endpoint that is not amazonaws.com is treated as MinIO.
 */
export function usesPathStyle(endpoint: string): boolean {
  const host = new URL(endpoint).hostname;
  return host !== 's3.amazonaws.com' && !host.endsWith('.amazonaws.com');
}

/**
 * WHY: the bucket stays private. Callers get a signed URL, never a permanent public
 * address. Server-side encryption is set on the put so a copy of the disk is not the
 * photo in the clear. The content type is stored with the object so a signed GET is
 * still an image.
 */
export function createPhotoStorage(config: PhotoBucketConfig): PhotoStorage {
  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: usesPathStyle(config.endpoint),
    credentials: {
      accessKeyId: config.accessKey,
      secretAccessKey: config.secretKey,
    },
  });

  return {
    async putPhoto(key, body, contentType) {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ServerSideEncryption: 'AES256',
        }),
      );
    },

    async getSignedPhotoUrl(key, expiresInSeconds = DEFAULT_URL_SECONDS) {
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: config.bucket,
          Key: key,
        }),
        { expiresIn: expiresInSeconds },
      );
    },

    async deletePhoto(key) {
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.bucket,
          Key: key,
        }),
      );
    },

    async listPhotos() {
      const found: StoredPhoto[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: config.bucket,
            ContinuationToken: token,
          }),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key !== undefined && item.LastModified !== undefined) {
            found.push({ key: item.Key, lastModified: item.LastModified });
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
      return found;
    },
  };
}
