// Event cover images: type sniffed from the bytes (never the filename or Content-Type), stored in Postgres.
import type { FastifyInstance } from 'fastify';
import type { AppCtx } from '../app.ts';
import { tx as withTx } from '../db.ts';
import { err, notFound, validation } from '../errors.ts';
import { filePart, orgEvent } from '../attendees/routes.ts';
import { ID_RE } from '../lib/ids.ts';

const MAX_COVER_BYTES = 5_242_880;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImage(b: Buffer): 'image/png' | 'image/jpeg' | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG)) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

export function coverRoutes(app: FastifyInstance, { sql }: AppCtx) {
  app.put('/api/orgs/:orgId/events/:eventId/cover', { config: { access: 'org:member' } }, async (req) => {
    const ev = await orgEvent(sql, req);
    const buf = await filePart(req, MAX_COVER_BYTES);
    if (!buf.length) throw validation('File is empty');
    const type = sniffImage(buf);
    if (!type) throw err(400, 'unsupported_media_type', 'Cover must be a PNG or JPEG image');
    if (ev.status === 'cancelled') throw err(409, 'event_cancelled', 'Event is cancelled');
    await withTx(sql, async (tx) => {
      await tx`insert into event_covers (event_id, content_type, bytes) values (${ev.id}, ${type}, ${buf})
        on conflict (event_id) do update set content_type = excluded.content_type, bytes = excluded.bytes, updated_at = clock_timestamp()`;
      await tx`update events set has_cover = true, updated_at = clock_timestamp() where id = ${ev.id} and not has_cover`;
    });
    return { cover_url: `/api/events/${ev.id}/cover` };
  });

  app.get('/api/events/:eventId/cover', { config: { access: 'public' } }, async (req, reply) => {
    const id = (req.params as any).eventId as string;
    const [c] = ID_RE.test(id) ? await sql`select c.content_type, c.bytes from event_covers c join events e on e.id = c.event_id
      where e.id = ${id} and e.status = 'published'` : [];
    if (!c) throw notFound();
    return reply.type(c.content_type).header('content-disposition', 'inline').header('cache-control', 'no-cache')
      .header('content-security-policy', "default-src 'none'; sandbox").send(c.bytes);
  });
}
