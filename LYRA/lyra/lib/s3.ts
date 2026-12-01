import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'

// Uses S3_* names, not the AWS_* equivalents -- Netlify Functions run on AWS Lambda,
// which auto-injects AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_REGION for its own
// execution role and blocks overriding them ("reserved env var"). Reading the AWS_*
// names here silently picked up Lambda's own credentials -- valid, but with zero
// permission on our bucket -- instead of throwing, so every upload 403'd.
export const s3 = new S3Client({
  region: process.env.S3_REGION ?? 'ap-southeast-2',
  credentials: {
    accessKeyId:     process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  },
})

const BUCKET = process.env.AWS_S3_BUCKET!

// getUploadPresignedUrl (a presigned PUT) was removed once the last caller
// moved to createPresignedPost. Deliberately not kept "just in case": a
// presigned PUT cannot carry a content-length-range condition, so every route
// that used it had no enforceable upload size limit. Leaving it exported
// invited the next upload route to reintroduce that hole. Use
// createPresignedPost with Conditions instead -- see
// app/api/upload/presign/route.ts.

/**
 * Deletes an object from S3.
 *
 * Currently has no caller. Its only one was the brand-guideline document
 * delete, removed 2026-12-01 along with the rest of that never-wired upload.
 *
 * Kept deliberately, unlike getUploadPresignedUrl above: that helper was
 * removed because leaving it exported invited the next upload route to
 * reintroduce an unbounded PUT, whereas this one is not a hazard and is
 * explicitly wanted. LYRA-Data-Register.md section 5.2 records that erasure
 * deletes database rows but never S3 objects -- brand documents, media and
 * workspace logos all survive account deletion as orphans -- and the fix for
 * that is this function, called from the two deletion transactions. Removing
 * it now would mean writing it again then.
 */
export async function deleteObject(key: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
}

/** Returns the object's LastModified timestamp, or null if it doesn't exist. */
export async function headObjectLastModified(key: string): Promise<Date | null> {
  try {
    const res = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))
    return res.LastModified ?? null
  } catch {
    return null
  }
}

/** Fetches an object's full body as a Buffer. */
export async function getObjectBuffer(key: string): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
  const chunks: Uint8Array[] = []
  // @ts-expect-error -- Body is a Node Readable in the Lambda/Node runtime this route runs in
  for await (const chunk of res.Body) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/** Uploads a Buffer directly (server-side; not a presigned client upload). */
export async function putObjectBuffer(key: string, body: Buffer, contentType: string): Promise<void> {
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType }))
}
