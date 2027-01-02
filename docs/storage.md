# Photo storage

Slip photos live in a private bucket. The API writes them with server-side encryption and reads them only through a signed URL that lasts 60 seconds. The object key is `slips/YYYY/MM/<random uuid>.jpg`, using the Johannesburg month. The key does not contain a name, an amount, or the original filename.

## Bucket settings

Production is `af-south-1`. Development uses the MinIO container from Docker Compose (`S3_ENDPOINT`). When the API talks to storage on a private name, `S3_PUBLIC_ENDPOINT` is the host the browser opens. A signed URL is issued for that public host.

- Block all public access. No public bucket policy and no public object ACL.
- Default encryption on (SSE-S3, AES-256).
- Versioning on.
- A lifecycle rule that moves non-current versions to cheaper storage.
- TLS required for the production endpoint.

The local MinIO bucket is created by the `minio-init` service. It is not reachable as a public website. A photo is readable only with a signature from `getSignedPhotoUrl`. The Compose file gives MinIO a development encryption key so the same SSE-S3 header used in production is accepted locally.
