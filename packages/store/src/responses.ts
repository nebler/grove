// The responses git's smart HTTP protocol answers with.

export const UPLOAD_RESULT = "application/x-git-upload-pack-result";
export const RECEIVE_RESULT = "application/x-git-receive-pack-result";

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
export const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });

export const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });
