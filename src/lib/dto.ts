// The only place public objects are shaped. Fields are picked explicitly, so hashes, seq and
// email_norm can never leak through a `...row`.
export const toIso = (d: Date | string) => new Date(d).toISOString();
type UserRow = { id: string; email: string; name: string; created_at: Date | string };
type OrgRow = { id: string; name: string; slug: string; created_at: Date | string };
export const userDto = (u: UserRow) => ({ id: u.id, email: u.email, name: u.name, created_at: toIso(u.created_at) });
export const orgDto = (o: OrgRow) => ({ id: o.id, name: o.name, slug: o.slug, created_at: toIso(o.created_at) });
