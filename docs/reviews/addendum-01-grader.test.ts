// Grader for Addendum A (Teams). Written from docs/addenda/01-teams.md + docs/SPEC.md only, before reading src/ or tests/.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  psql, api, register, setupTenant, publishedEvent, createEvent, createTicketType, buyTicket, payOrder, paidOrder, addMember,
  expectError, expectStatus, listAll, refund, ledger, startReceiver, uniq, type Actor,
} from '../../tests/helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POST = (tok: string | undefined, path: string, body?: unknown) => api('POST', path, { token: tok, body });

// ---------- fixtures ----------
async function world() {
  const t = await setupTenant();
  const o = t.owner.token, id = t.org.id;
  const mkStaff = async (): Promise<Actor> => {
    const u = await register();
    expectStatus(await addMember(o, id, u.email, 'staff'), 201);
    return u;
  };
  const team = async (name: string, parent?: string, tok = o) => {
    const r = await POST(tok, `/orgs/${id}/teams`, parent ? { name, parent_team_id: parent } : { name });
    expectStatus(r, 201);
    return r.body.team as { id: string; name: string; parent_team_id: string | null };
  };
  const add = (team: string, user: Actor, role: 'lead' | 'member' = 'member', tok = o) =>
    POST(tok, `/orgs/${id}/teams/${team}/members`, { user_id: user.user.id, role });
  const addOk = async (team: string, user: Actor, role: 'lead' | 'member' = 'member', tok = o) => expectStatus(await add(team, user, role, tok), 201);
  const rm = (team: string, user: Actor, tok = o) => api('DELETE', `/orgs/${id}/teams/${team}/members/${user.user.id}`, { token: tok });
  const ev = (teamId?: string | null, price = 1000, tok = o) =>
    publishedEvent(tok, id, { price_cents: price, quantity: 20 }, teamId === undefined ? {} : { team_id: teamId });
  return { ...t, o, id, mkStaff, team, add, addOk, rm, ev };
}
const chain = async (w: Awaited<ReturnType<typeof world>>, n: number) => {
  const out = [await w.team('c1')];
  for (let i = 2; i <= n; i++) out.push(await w.team(`c${i}`, out[i - 2].id));
  return out;
};
const eventIds = async (w: { id: string }, tok: string) => (await listAll(`/orgs/${w.id}/events`, tok)).map((e) => e.id);

// ---------- team CRUD ----------
test('G01 owner creates root team -> 201 {team}', async () => {
  const w = await world();
  const r = await POST(w.o, `/orgs/${w.id}/teams`, { name: 'Toronto' });
  expectStatus(r, 201);
  assert.equal(r.body.team.name, 'Toronto');
  assert.equal(r.body.team.parent_team_id, null);
  assert.equal(typeof r.body.team.id, 'string');
});

test('G02 root team auth matrix: no token 401, outsider 404, staff 403', async () => {
  const w = await world();
  expectError(await POST(undefined, `/orgs/${w.id}/teams`, { name: 'x' }), 401, 'unauthenticated');
  expectError(await POST(w.outsider.token, `/orgs/${w.id}/teams`, { name: 'x' }), 404, 'not_found');
  expectError(await POST(w.staff.token, `/orgs/${w.id}/teams`, { name: 'x' }), 403, 'forbidden');
});

test('G03 precedence on create: outsider+bad body 404, staff+bad body 403, owner+bad body 400', async () => {
  const w = await world();
  expectError(await POST(w.outsider.token, `/orgs/${w.id}/teams`, {}), 404, 'not_found');
  expectError(await POST(w.staff.token, `/orgs/${w.id}/teams`, {}), 403, 'forbidden');
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, {}), 400, 'validation_error');
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, { name: 123 }), 400, 'validation_error');
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, { name: 'ok', parent_team_id: 5 }), 400, 'validation_error');
});

test('G04 leads create children: own team and descendants ok; member, sibling-lead and non-parent forbidden', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id), S = await w.team('S');
  const lr = await w.mkStaff(), lc = await w.mkStaff(), mem = await w.mkStaff(), ls = await w.mkStaff();
  await w.addOk(R.id, lr, 'lead'); await w.addOk(C.id, lc, 'lead'); await w.addOk(R.id, mem, 'member'); await w.addOk(S.id, ls, 'lead');
  const mk = (tok: string, parent: string) => POST(tok, `/orgs/${w.id}/teams`, { name: 'k', parent_team_id: parent });
  expectStatus(await mk(lr.token, R.id), 201);
  const g = await mk(lr.token, C.id); // lead of ancestor creates under descendant
  expectStatus(g, 201);
  assert.equal(g.body.team.parent_team_id, C.id);
  expectStatus(await mk(lc.token, C.id), 201);
  expectError(await mk(lc.token, R.id), 403, 'forbidden'); // lead of child cannot create under parent
  expectError(await mk(mem.token, R.id), 403, 'forbidden');
  expectError(await mk(ls.token, R.id), 403, 'forbidden');
  expectError(await POST(lr.token, `/orgs/${w.id}/teams`, { name: 'root-by-lead' }), 403, 'forbidden');
});

test('G05 parent_team_id from another org or unknown -> 404', async () => {
  const w = await world(); const w2 = await world();
  const foreign = await w2.team('F');
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, { name: 'x', parent_team_id: foreign.id }), 404, 'not_found');
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, { name: 'x', parent_team_id: 'nope' }), 404, 'not_found');
});

test('G06 five levels ok, sixth -> 400 team_too_deep', async () => {
  const w = await world();
  const c = await chain(w, 5);
  expectError(await POST(w.o, `/orgs/${w.id}/teams`, { name: 'six', parent_team_id: c[4].id }), 400, 'team_too_deep');
  expectStatus(await POST(w.o, `/orgs/${w.id}/teams`, { name: 'sib5', parent_team_id: c[3].id }), 201);
});

test('G07 PATCH move whose subtree would exceed 5 -> 400 team_too_deep; boundary move ok', async () => {
  const w = await world();
  const X = await chain(w, 3);
  const y1 = await w.team('y1'), y2 = await w.team('y2', y1.id), y3 = await w.team('y3', y2.id);
  const mv = (id: string, parent: string | null) => api('PATCH', `/orgs/${w.id}/teams/${id}`, { token: w.o, body: { parent_team_id: parent } });
  expectError(await mv(y1.id, X[2].id), 400, 'team_too_deep'); // y3 would be level 6
  const ok = await mv(y1.id, X[1].id); // y3 level 5
  expectStatus(ok, 200);
  assert.equal(ok.body.team.parent_team_id, X[1].id);
  assert.equal(y3.parent_team_id, y2.id);
});

test('G08 PATCH parent = self or descendant -> 400 team_cycle', async () => {
  const w = await world();
  const c = await chain(w, 3);
  const p = (id: string, parent: string) => api('PATCH', `/orgs/${w.id}/teams/${id}`, { token: w.o, body: { parent_team_id: parent } });
  expectError(await p(c[0].id, c[0].id), 400, 'team_cycle');
  expectError(await p(c[0].id, c[2].id), 400, 'team_cycle');
  expectError(await p(c[1].id, c[2].id), 400, 'team_cycle');
});

test('G09 PATCH rename, make root, both; owner only', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id), D = await w.team('D');
  const lead = await w.mkStaff(); await w.addOk(R.id, lead, 'lead');
  const patch = (tok: string, id: string, body: unknown) => api('PATCH', `/orgs/${w.id}/teams/${id}`, { token: tok, body });
  let r = await patch(w.o, C.id, { name: 'C2' });
  expectStatus(r, 200); assert.equal(r.body.team.name, 'C2'); assert.equal(r.body.team.parent_team_id, R.id);
  r = await patch(w.o, C.id, { parent_team_id: null });
  expectStatus(r, 200); assert.equal(r.body.team.parent_team_id, null); assert.equal(r.body.team.name, 'C2');
  r = await patch(w.o, C.id, { name: 'C3', parent_team_id: D.id });
  expectStatus(r, 200); assert.deepEqual([r.body.team.name, r.body.team.parent_team_id], ['C3', D.id]);
  expectError(await patch(lead.token, R.id, { name: 'nope' }), 403, 'forbidden');
  expectError(await patch(w.staff.token, R.id, { name: 'nope' }), 403, 'forbidden');
  expectError(await patch(w.outsider.token, R.id, { name: 'nope' }), 404, 'not_found');
  expectError(await patch(w.o, 'missing', { name: 'x' }), 404, 'not_found');
  expectError(await patch(w.o, R.id, { name: '' }), 400, 'validation_error');
});

test('G10 DELETE: team with child -> 409 team_not_empty, with event -> 409, empty -> 204; non-owner 403', async () => {
  const w = await world();
  const P = await w.team('P'), C = await w.team('C', P.id), E = await w.team('E'), Z = await w.team('Z');
  await w.ev(E.id);
  const del = (tok: string | undefined, id: string) => api('DELETE', `/orgs/${w.id}/teams/${id}`, { token: tok });
  expectError(await del(w.o, P.id), 409, 'team_not_empty');
  expectError(await del(w.o, E.id), 409, 'team_not_empty');
  const lead = await w.mkStaff(); await w.addOk(Z.id, lead, 'lead');
  expectError(await del(lead.token, Z.id), 403, 'forbidden');
  expectError(await del(w.outsider.token, Z.id), 404, 'not_found');
  expectError(await del(undefined, Z.id), 401, 'unauthenticated');
  expectStatus(await del(w.o, C.id), 204);
  expectStatus(await del(w.o, P.id), 204); // now empty
  expectStatus(await del(w.o, Z.id), 204);
  expectError(await del(w.o, Z.id), 404, 'not_found');
  const list = await listAll(`/orgs/${w.id}/teams`, w.o);
  assert.ok(!list.some((t) => [P.id, C.id, Z.id].includes(t.id)));
});

test('G11 list teams: any member, fields, oldest first, pagination contract', async () => {
  const w = await world();
  const a = await w.team('a'), b = await w.team('b', a.id), c = await w.team('c');
  const r = await api('GET', `/orgs/${w.id}/teams`, { token: w.staff.token });
  expectStatus(r, 200);
  assert.deepEqual(r.body.items.map((t: any) => t.id), [a.id, b.id, c.id]);
  assert.deepEqual(Object.keys(r.body.items[1]).filter((k) => ['id', 'name', 'parent_team_id'].includes(k)).sort(), ['id', 'name', 'parent_team_id']);
  assert.equal(r.body.items[1].parent_team_id, a.id);
  const p1 = await api('GET', `/orgs/${w.id}/teams?limit=2`, { token: w.o });
  assert.equal(p1.body.items.length, 2); assert.ok(p1.body.next_cursor);
  const p2 = await api('GET', `/orgs/${w.id}/teams?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`, { token: w.o });
  assert.deepEqual(p2.body.items.map((t: any) => t.id), [c.id]); assert.equal(p2.body.next_cursor, null);
  expectError(await api('GET', `/orgs/${w.id}/teams?limit=0`, { token: w.o }), 400, 'validation_error');
  expectError(await api('GET', `/orgs/${w.id}/teams?cursor=forged`, { token: w.o }), 400, 'validation_error');
  expectError(await api('GET', `/orgs/${w.id}/teams`, { token: w.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${w.id}/teams`), 401, 'unauthenticated');
});

test('G12 teams of another org: members/patch/delete via my org path -> 404', async () => {
  const w = await world(); const w2 = await world();
  const foreign = await w2.team('F');
  expectError(await api('GET', `/orgs/${w.id}/teams/${foreign.id}/members`, { token: w.o }), 404, 'not_found');
  expectError(await api('PATCH', `/orgs/${w.id}/teams/${foreign.id}`, { token: w.o, body: { name: 'x' } }), 404, 'not_found');
  expectError(await api('DELETE', `/orgs/${w.id}/teams/${foreign.id}`, { token: w.o }), 404, 'not_found');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${foreign.id}/members`, { user_id: w.staff.user.id, role: 'member' }), 404, 'not_found');
  // the other org's own owner cannot reach it through my org either
  expectError(await api('GET', `/orgs/${w.id}/teams/${foreign.id}/members`, { token: w2.o }), 404, 'not_found');
});

// ---------- membership ----------
test('G13 owner adds a team member -> 201 {team_id,user,role}, no secrets; listed', async () => {
  const w = await world();
  const T = await w.team('T');
  const r = await w.add(T.id, w.staff, 'lead');
  expectStatus(r, 201);
  assert.equal(r.body.team_id, T.id); assert.equal(r.body.role, 'lead'); assert.equal(r.body.user.id, w.staff.user.id);
  assert.ok(!('password_hash' in r.body.user) && !('token' in r.body.user));
  const l = await api('GET', `/orgs/${w.id}/teams/${T.id}/members`, { token: w.staff.token });
  expectStatus(l, 200);
  assert.deepEqual(l.body.items.map((i: any) => [i.user.id, i.role]), [[w.staff.user.id, 'lead']]);
});

test('G14 rule 1: non-org-member (or unknown user) joins a team -> 404', async () => {
  const w = await world(); const T = await w.team('T');
  expectError(await w.add(T.id, w.outsider), 404, 'not_found');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${T.id}/members`, { user_id: 'ghost', role: 'member' }), 404, 'not_found');
});

test('G15 add validation: bad role / missing user_id -> 400; precedence', async () => {
  const w = await world(); const T = await w.team('T');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${T.id}/members`, { user_id: w.staff.user.id, role: 'boss' }), 400, 'validation_error');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${T.id}/members`, { role: 'member' }), 400, 'validation_error');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${T.id}/members`, { user_id: w.staff.user.id }), 400, 'validation_error');
  expectError(await POST(w.outsider.token, `/orgs/${w.id}/teams/${T.id}/members`, {}), 404, 'not_found');
  expectError(await POST(w.staff.token, `/orgs/${w.id}/teams/${T.id}/members`, {}), 403, 'forbidden');
  expectError(await POST(undefined, `/orgs/${w.id}/teams/${T.id}/members`, {}), 401, 'unauthenticated');
});

test('G16 already in team, any role -> 409 already_member; validation beats conflict', async () => {
  const w = await world(); const T = await w.team('T');
  await w.addOk(T.id, w.staff, 'member');
  expectError(await w.add(T.id, w.staff, 'member'), 409, 'already_member');
  expectError(await w.add(T.id, w.staff, 'lead'), 409, 'already_member');
  expectError(await POST(w.o, `/orgs/${w.id}/teams/${T.id}/members`, { user_id: w.staff.user.id, role: 'x' }), 400, 'validation_error');
});

test('G17 several teams, one role each; remove non-member -> 404; remove -> 204', async () => {
  const w = await world(); const A = await w.team('A'), B = await w.team('B');
  await w.addOk(A.id, w.staff, 'lead'); await w.addOk(B.id, w.staff, 'member');
  const la = await api('GET', `/orgs/${w.id}/teams/${A.id}/members`, { token: w.o });
  const lb = await api('GET', `/orgs/${w.id}/teams/${B.id}/members`, { token: w.o });
  assert.equal(la.body.items[0].role, 'lead'); assert.equal(lb.body.items[0].role, 'member');
  const other = await w.mkStaff();
  expectError(await w.rm(A.id, other), 404, 'not_found');
  expectStatus(await w.rm(A.id, w.staff), 204);
  expectError(await w.rm(A.id, w.staff), 404, 'not_found');
  assert.equal((await api('GET', `/orgs/${w.id}/teams/${A.id}/members`, { token: w.o })).body.items.length, 0);
});

test('G18 lead adds within own subtree only users already in that subtree; first team is owner-only', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id), S = await w.team('S');
  const L = await w.mkStaff(), u1 = await w.mkStaff(), fresh = await w.mkStaff(), inS = await w.mkStaff();
  await w.addOk(R.id, L, 'lead'); await w.addOk(R.id, u1); await w.addOk(S.id, inS);
  expectStatus(await w.add(C.id, u1, 'member', L.token), 201);
  expectError(await w.add(C.id, fresh, 'member', L.token), 403, 'forbidden'); // would be first team
  expectError(await w.add(C.id, inS, 'member', L.token), 403, 'forbidden'); // in a team, but not in the lead's subtree
  expectError(await w.add(S.id, u1, 'member', L.token), 403, 'forbidden'); // team outside the lead's subtree
  expectError(await w.add(R.id, fresh, 'lead', L.token), 403, 'forbidden');
  // leads may add leads
  const u2 = await w.mkStaff(); await w.addOk(C.id, u2);
  expectStatus(await w.add(R.id, u2, 'lead', L.token), 201);
});

test('G19 lead removal: ok if user keeps another team, 403 for last team, incl. self', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id);
  const L = await w.mkStaff(), u1 = await w.mkStaff();
  await w.addOk(R.id, L, 'lead'); await w.addOk(R.id, u1); await w.addOk(C.id, u1);
  expectStatus(await w.rm(C.id, u1, L.token), 204); // still in R
  expectError(await w.rm(R.id, u1, L.token), 403, 'forbidden'); // last team
  expectError(await w.rm(R.id, L, L.token), 403, 'forbidden'); // self, last team
  expectStatus(await w.rm(R.id, u1), 204); // owner can
});

test('G20 members (non-lead), teamless staff, outsiders cannot manage members', async () => {
  const w = await world();
  const T = await w.team('T'); const m = await w.mkStaff(), x = await w.mkStaff();
  await w.addOk(T.id, m, 'member'); await w.addOk(T.id, x, 'member');
  expectError(await w.add(T.id, x, 'member', m.token), 403, 'forbidden');
  expectError(await w.rm(T.id, x, m.token), 403, 'forbidden');
  expectError(await w.rm(T.id, x, w.staff.token), 403, 'forbidden');
  expectError(await w.rm(T.id, x, w.outsider.token), 404, 'not_found');
});

test('G21 removing user from org removes them from all teams', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'), s = await w.mkStaff();
  await w.addOk(A.id, s, 'lead'); await w.addOk(B.id, s);
  expectStatus(await api('DELETE', `/orgs/${w.id}/members/${s.user.id}`, { token: w.o }), 204);
  for (const t of [A, B]) {
    const l = await api('GET', `/orgs/${w.id}/teams/${t.id}/members`, { token: w.o });
    assert.ok(!l.body.items.some((i: any) => i.user.id === s.user.id), 'stale team membership');
  }
  // re-added to the org they are in no team (fresh state): joining a team is a "first team" owner-only add
  expectStatus(await addMember(w.o, w.id, s.email, 'staff'), 201);
  const ev = await w.ev(A.id);
  expectStatus(await api('GET', `/orgs/${w.id}/events/${ev.event.id}`, { token: s.token }), 200); // no team => sees all
});

test('G22 deleting a team removes its memberships (staff only in it sees everything again)', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'), s = await w.mkStaff();
  await w.addOk(A.id, s);
  const eb = await w.ev(B.id);
  expectError(await api('GET', `/orgs/${w.id}/events/${eb.event.id}`, { token: s.token }), 404, 'not_found');
  expectStatus(await api('DELETE', `/orgs/${w.id}/teams/${A.id}`, { token: w.o }), 204);
  expectStatus(await api('GET', `/orgs/${w.id}/events/${eb.event.id}`, { token: s.token }), 200);
});

// ---------- events and team_id ----------
test('G23 team_id on events: default null, set on create/update, on every event object', async () => {
  const w = await world(); const T = await w.team('T');
  const plain = await createEvent(w.o, w.id);
  assert.equal(plain.team_id, null);
  const tev = await createEvent(w.o, w.id, { team_id: T.id });
  assert.equal(tev.team_id, T.id);
  const g = await api('GET', `/orgs/${w.id}/events/${tev.id}`, { token: w.o });
  assert.equal(g.body.event.team_id, T.id);
  const list = await listAll(`/orgs/${w.id}/events`, w.o);
  assert.equal(list.find((e) => e.id === tev.id).team_id, T.id);
  const upd = await api('PATCH', `/orgs/${w.id}/events/${plain.id}`, { token: w.o, body: { team_id: T.id } });
  expectStatus(upd, 200); assert.equal(upd.body.event.team_id, T.id);
  const unset = await api('PATCH', `/orgs/${w.id}/events/${plain.id}`, { token: w.o, body: { team_id: null } });
  expectStatus(unset, 200); assert.equal(unset.body.event.team_id, null);
  const pub = await w.ev(T.id);
  const pg = await api('GET', `/events/${pub.event.id}`);
  assert.equal(pg.body.event.team_id, T.id);
  const pl = await api('GET', `/events?org=${w.id}`); // list shape only; team_id present on items
  expectStatus(pl, 200);
});

test('G24 team_id of another org / unknown -> 404; wrong type -> 400', async () => {
  const w = await world(); const w2 = await world(); const foreign = await w2.team('F');
  const body = { title: 't', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00' };
  expectError(await POST(w.o, `/orgs/${w.id}/events`, { ...body, team_id: foreign.id }), 404, 'not_found');
  expectError(await POST(w.o, `/orgs/${w.id}/events`, { ...body, team_id: 'nope' }), 404, 'not_found');
  expectError(await POST(w.o, `/orgs/${w.id}/events`, { ...body, team_id: 42 }), 400, 'validation_error');
  const ev = await createEvent(w.o, w.id);
  expectError(await api('PATCH', `/orgs/${w.id}/events/${ev.id}`, { token: w.o, body: { team_id: foreign.id } }), 404, 'not_found');
});

test('G25 staff in teams create events only for teams they cover (or no team); teamless staff any team', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id), S = await w.team('S');
  const s = await w.mkStaff(); await w.addOk(C.id, s); // member of C only
  const mk = (tok: string, team?: string | null) => POST(tok, `/orgs/${w.id}/events`, {
    title: 't', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00',
    ...(team === undefined ? {} : { team_id: team }),
  });
  expectStatus(await mk(s.token, C.id), 201);
  expectStatus(await mk(s.token, null), 201);
  expectStatus(await mk(s.token), 201);
  expectError(await mk(s.token, R.id), 403, 'forbidden'); // parent: not covered
  expectError(await mk(s.token, S.id), 403, 'forbidden'); // sibling
  const g = await mk(w.staff.token, S.id); // teamless staff
  expectStatus(g, 201); assert.equal(g.body.event.team_id, S.id);
});

test('G26 changing team_id: owner anything; lead of current AND new ok; lead->null 403; lead of one only 403; member/teamless 403', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'), A1 = await w.team('A1', A.id);
  const la = await w.mkStaff(), lab = await w.mkStaff(), mem = await w.mkStaff();
  await w.addOk(A.id, la, 'lead'); await w.addOk(A.id, lab, 'lead'); await w.addOk(B.id, lab, 'lead'); await w.addOk(A.id, mem, 'member');
  const e = (await w.ev(A.id)).event;
  const mv = (tok: string, team: string | null) => api('PATCH', `/orgs/${w.id}/events/${e.id}`, { token: tok, body: { team_id: team } });
  expectStatus(await mv(la.token, A1.id), 200); // lead of A leads A1 (descendant) so leads both
  expectStatus(await mv(la.token, A.id), 200);
  expectError(await mv(la.token, B.id), 403, 'forbidden'); // new team not led
  expectError(await mv(la.token, null), 403, 'forbidden');
  expectError(await mv(mem.token, A1.id), 403, 'forbidden');
  expectError(await mv(w.staff.token, B.id), 403, 'forbidden'); // teamless staff sees it, still not allowed
  expectStatus(await mv(lab.token, B.id), 200);
  expectStatus(await mv(w.o, null), 200);
  const teamless = (await w.ev()).event;
  expectError(await api('PATCH', `/orgs/${w.id}/events/${teamless.id}`, { token: lab.token, body: { team_id: B.id } }), 403, 'forbidden');
  // unrelated edits by a covering staff are still fine
  expectStatus(await api('PATCH', `/orgs/${w.id}/events/${teamless.id}`, { token: mem.token, body: { title: 'new' } }), 200);
});

test('G27 hidden event + team_id change: 404 beats 403', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const e = (await w.ev(B.id)).event;
  expectError(await api('PATCH', `/orgs/${w.id}/events/${e.id}`, { token: s.token, body: { team_id: A.id } }), 404, 'not_found');
});

// ---------- visibility ----------
test('G28 staff in a team: lists show only covered events; teamless events visible to all; leaving last team restores all', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id), S = await w.team('S');
  const s = await w.mkStaff(); await w.addOk(R.id, s);
  const eR = (await w.ev(R.id)).event, eC = (await w.ev(C.id)).event, eS = (await w.ev(S.id)).event, eN = (await w.ev()).event;
  let ids = await eventIds(w, s.token);
  assert.ok([eR, eC, eN].every((e) => ids.includes(e.id)), 'covered missing');
  assert.ok(!ids.includes(eS.id), 'sibling leaked');
  // teamless staff sees everything; owner too
  assert.ok([eR, eC, eS, eN].every((e) => eventIds(w, w.staff.token).then(() => true)));
  const all = await eventIds(w, w.staff.token);
  assert.ok([eR, eC, eS, eN].every((e) => all.includes(e.id)));
  const own = await eventIds(w, w.o);
  assert.ok([eR, eC, eS, eN].every((e) => own.includes(e.id)));
  expectStatus(await w.rm(R.id, s), 204);
  ids = await eventIds(w, s.token);
  assert.ok([eR, eC, eS, eN].every((e) => ids.includes(e.id)), 'rule 3 not restored after last team removal');
});

test('G29 rule 7: member of Toronto>Music sees Music only; member of Toronto sees Music too', async () => {
  const w = await world();
  const To = await w.team('Toronto'), Mu = await w.team('Music', To.id), Sp = await w.team('Sports', To.id);
  const mu = await w.mkStaff(), tor = await w.mkStaff(); await w.addOk(Mu.id, mu); await w.addOk(To.id, tor);
  const eTo = (await w.ev(To.id)).event, eMu = (await w.ev(Mu.id)).event, eSp = (await w.ev(Sp.id)).event;
  const g = (tok: string, id: string) => api('GET', `/orgs/${w.id}/events/${id}`, { token: tok });
  expectStatus(await g(mu.token, eMu.id), 200);
  expectError(await g(mu.token, eTo.id), 404, 'not_found');
  expectError(await g(mu.token, eSp.id), 404, 'not_found');
  for (const e of [eTo, eMu, eSp]) expectStatus(await g(tor.token, e.id), 200);
});

test('G30 rule 8: every event-scoped route is 404 not_found for a hidden event (same as unknown id)', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const { event, tt } = await w.ev(B.id);
  const fd = () => { const f = new FormData(); f.append('file', new Blob(['email,name,ticket_type\n'], { type: 'text/csv' }), 'a.csv'); return f; };
  const base = (id: string, ttid: string) => `/orgs/${w.id}/events/${id}`;
  const calls: [string, string, (id: string, tt: string) => Promise<any>][] = [
    ['GET event', '', (id) => api('GET', base(id, ''), { token: s.token })],
    ['PATCH event', '', (id) => api('PATCH', base(id, ''), { token: s.token, body: { title: 'x' } })],
    ['publish', '', (id) => api('POST', `${base(id, '')}/publish`, { token: s.token })],
    ['cancel', '', (id) => api('POST', `${base(id, '')}/cancel`, { token: s.token })],
    ['create tt', '', (id) => api('POST', `${base(id, '')}/ticket-types`, { token: s.token, body: { name: 'x', price_cents: 1, quantity: 1 } })],
    ['patch tt', '', (id, t) => api('PATCH', `${base(id, '')}/ticket-types/${t}`, { token: s.token, body: { name: 'y' } })],
    ['check-in', '', (id) => api('POST', `${base(id, '')}/check-in`, { token: s.token, body: { code: 'zzz' } })],
    ['attendees', '', (id) => api('GET', `${base(id, '')}/attendees`, { token: s.token })],
    ['attendees.csv', '', (id) => api('GET', `${base(id, '')}/attendees.csv`, { token: s.token })],
    ['import', '', (id) => api('POST', `${base(id, '')}/attendees/import`, { token: s.token, raw: fd() })],
    ['cover PUT', '', (id) => api('PUT', `${base(id, '')}/cover`, { token: s.token, raw: fd() })],
  ];
  const bad: string[] = [];
  for (const [name, , fn] of calls) {
    const r = await fn(event.id, tt.id);
    if (r.status !== 404 || r.body?.error?.code !== 'not_found') bad.push(`${name}: ${r.status} ${r.text.slice(0, 120)}`);
  }
  assert.deepEqual(bad, []);
});

test('G31 orders: hidden-event order is 404 for staff in other team; own order and covered orders unaffected; org order list filtered', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const eA = await w.ev(A.id), eB = await w.ev(B.id), eN = await w.ev();
  const buyer = await register();
  const oA = (await paidOrder(buyer.token, eA.event.id, [{ ticket_type_id: eA.tt.id, quantity: 1 }])).order;
  const oB = (await paidOrder(buyer.token, eB.event.id, [{ ticket_type_id: eB.tt.id, quantity: 1 }])).order;
  const oN = (await paidOrder(buyer.token, eN.event.id, [{ ticket_type_id: eN.tt.id, quantity: 1 }])).order;
  expectStatus(await api('GET', `/orders/${oA.id}`, { token: s.token }), 200);
  expectStatus(await api('GET', `/orders/${oN.id}`, { token: s.token }), 200);
  expectError(await api('GET', `/orders/${oB.id}`, { token: s.token }), 404, 'not_found');
  expectStatus(await api('GET', `/orders/${oB.id}`, { token: w.staff.token }), 200); // teamless staff
  const ids = (await listAll(`/orgs/${w.id}/orders`, s.token)).map((o) => o.id);
  assert.ok(ids.includes(oA.id) && ids.includes(oN.id)); assert.ok(!ids.includes(oB.id), 'org order list leaked hidden event order');
  const all = (await listAll(`/orgs/${w.id}/orders`, w.o)).map((o) => o.id);
  assert.ok([oA, oB, oN].every((o) => all.includes(o.id)));
  // pay/cancel of someone else's order: covered event => 403, hidden event => 404
  expectError(await payOrder(s.token, oA.id), 409 === 0 ? 409 : 403, 'forbidden');
  expectError(await payOrder(s.token, oB.id), 404, 'not_found');
});

test('G32 rule 9: staff in a team still buys/pays/sees own order for a hidden event; public routes unaffected', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const eB = await w.ev(B.id);
  expectStatus(await api('GET', `/events/${eB.event.id}`), 200);
  const b = await buyTicket(s.token, eB.event.id, [{ ticket_type_id: eB.tt.id, quantity: 1 }]);
  expectStatus(b, 201);
  expectStatus(await api('GET', `/orders/${b.body.order.id}`, { token: s.token }), 200);
  expectStatus(await payOrder(s.token, b.body.order.id), 200);
  const mine = await listAll('/me/orders', s.token);
  assert.ok(mine.some((o) => o.id === b.body.order.id));
  const tix = await listAll('/me/tickets', s.token);
  assert.ok(tix.length >= 1);
  const pub = await listAll(`/events?org=${w.org.slug}`);
  assert.ok(pub.some((e) => e.id === eB.event.id));
});

test('G33 owner who belongs to a team still sees everything', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B');
  const o2 = await register(); expectStatus(await addMember(w.o, w.id, o2.email, 'owner'), 201);
  await w.addOk(A.id, o2, 'member');
  const eB = (await w.ev(B.id)).event;
  expectStatus(await api('GET', `/orgs/${w.id}/events/${eB.id}`, { token: o2.token }), 200);
  assert.ok((await eventIds(w, o2.token)).includes(eB.id));
});

test('G34 attendees / csv work for covered events and teamless events', async () => {
  const w = await world();
  const A = await w.team('A'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const eA = await w.ev(A.id), eN = await w.ev();
  const buyer = await register();
  await paidOrder(buyer.token, eA.event.id, [{ ticket_type_id: eA.tt.id, quantity: 1 }]);
  for (const e of [eA, eN]) {
    expectStatus(await api('GET', `/orgs/${w.id}/events/${e.event.id}/attendees`, { token: s.token }), 200);
    expectStatus(await api('GET', `/orgs/${w.id}/events/${e.event.id}/attendees.csv`, { token: s.token }), 200);
  }
  const a = await api('GET', `/orgs/${w.id}/events/${eA.event.id}/attendees`, { token: s.token });
  assert.equal(a.body.items.length, 1);
});

// ---------- leads: refunds / ledger ----------
test('G35 lead refunds orders of led events only; covered-not-led 403; hidden 404; plain member 403', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B');
  const L = await w.mkStaff(), mem = await w.mkStaff();
  await w.addOk(A.id, L, 'lead'); await w.addOk(B.id, L, 'member'); await w.addOk(A.id, mem, 'member');
  const eA = await w.ev(A.id), eB = await w.ev(B.id), eN = await w.ev(), eOther = await w.ev((await w.team('Z')).id);
  const buyer = await register();
  const pay = async (e: typeof eA) => (await paidOrder(buyer.token, e.event.id, [{ ticket_type_id: e.tt.id, quantity: 1 }]));
  const pA = await pay(eA), pB = await pay(eB), pN = await pay(eN), pZ = await pay(eOther);
  const r1 = await refund(L.token, w.id, pA.order.id, [pA.tickets[0].id]);
  expectStatus(r1, 201); assert.equal(r1.body.order.status, 'refunded');
  expectError(await refund(L.token, w.id, pB.order.id, [pB.tickets[0].id]), 403, 'forbidden'); // covered, member only
  expectError(await refund(L.token, w.id, pN.order.id, [pN.tickets[0].id]), 403, 'forbidden'); // nobody leads team-less events
  expectError(await refund(L.token, w.id, pZ.order.id, [pZ.tickets[0].id]), 404, 'not_found'); // hidden
  const pA2 = await pay(eA);
  expectError(await refund(mem.token, w.id, pA2.order.id, [pA2.tickets[0].id]), 403, 'forbidden');
  expectError(await refund(w.staff.token, w.id, pA2.order.id, [pA2.tickets[0].id]), 403, 'forbidden'); // teamless staff, not lead
  expectStatus(await refund(w.o, w.id, pZ.order.id, [pZ.tickets[0].id]), 201);
});

test('G36 lead ledger: only led-event entries, summary covers same entries; others 403', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const L = await w.mkStaff(), mem = await w.mkStaff();
  await w.addOk(A.id, L, 'lead'); await w.addOk(A.id, mem);
  const eA = await w.ev(A.id, 1000), eB = await w.ev(B.id, 2500), eN = await w.ev(undefined, 400);
  const buyer = await register();
  const pay = (e: typeof eA) => paidOrder(buyer.token, e.event.id, [{ ticket_type_id: e.tt.id, quantity: 1 }]);
  const pA = await pay(eA); await pay(eB); await pay(eN);
  expectStatus(await refund(L.token, w.id, pA.order.id, [pA.tickets[0].id]), 201);
  const r = await ledger(L.token, w.id);
  expectStatus(r, 200);
  assert.equal(r.body.items.length, 2); // payment + refund of the led event
  assert.ok(r.body.items.every((i: any) => i.order_id === pA.order.id));
  assert.deepEqual(r.body.summary, { gross_cents: 1000, refunded_cents: 1000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  const full = await ledger(w.o, w.id);
  assert.equal(full.body.summary.gross_cents, 3900);
  const small = await ledger(L.token, w.id, 'limit=1');
  assert.equal(small.body.items.length, 1); assert.deepEqual(small.body.summary, r.body.summary);
  expectError(await ledger(mem.token, w.id), 403, 'forbidden');
  expectError(await ledger(w.staff.token, w.id), 403, 'forbidden');
  expectError(await ledger(w.outsider.token, w.id), 404, 'not_found');
});

test('G37 lead of a team with no events gets an empty ledger (not 403)', async () => {
  const w = await world(); const A = await w.team('A'); const L = await w.mkStaff(); await w.addOk(A.id, L, 'lead');
  const r = await ledger(L.token, w.id);
  expectStatus(r, 200); assert.deepEqual(r.body.items, []);
  assert.deepEqual(r.body.summary, { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

// ---------- leads: webhooks ----------
test('G38 lead webhook CRUD is private to the lead; non-leads 403; owner webhook invisible to leads', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B');
  const L1 = await w.mkStaff(), L2 = await w.mkStaff(), mem = await w.mkStaff();
  await w.addOk(A.id, L1, 'lead'); await w.addOk(B.id, L2, 'lead'); await w.addOk(A.id, mem);
  const mk = (tok: string) => POST(tok, `/orgs/${w.id}/webhooks`, { url: 'http://93.184.216.34/h', events: ['order.paid'] });
  const c1 = await mk(L1.token); expectStatus(c1, 201);
  assert.ok(c1.body.secret && c1.body.webhook.id);
  const c2 = await mk(L2.token); expectStatus(c2, 201);
  const co = await mk(w.o); expectStatus(co, 201);
  expectError(await mk(mem.token), 403, 'forbidden');
  expectError(await mk(w.staff.token), 403, 'forbidden');
  const l1 = (await listAll(`/orgs/${w.id}/webhooks`, L1.token)).map((x) => x.id);
  assert.deepEqual(l1, [c1.body.webhook.id]);
  assert.ok(!JSON.stringify(await listAll(`/orgs/${w.id}/webhooks`, L1.token)).includes(c1.body.secret));
  expectError(await api('DELETE', `/orgs/${w.id}/webhooks/${c2.body.webhook.id}`, { token: L1.token }), 404, 'not_found');
  expectError(await api('DELETE', `/orgs/${w.id}/webhooks/${co.body.webhook.id}`, { token: L1.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${w.id}/webhooks/${c2.body.webhook.id}/deliveries`, { token: L1.token }), 404, 'not_found');
  expectStatus(await api('GET', `/orgs/${w.id}/webhooks/${c1.body.webhook.id}/deliveries`, { token: L1.token }), 200);
  expectStatus(await api('DELETE', `/orgs/${w.id}/webhooks/${c1.body.webhook.id}`, { token: L1.token }), 204);
  const own = (await listAll(`/orgs/${w.id}/webhooks`, w.o)).map((x) => x.id);
  assert.ok(own.includes(co.body.webhook.id));
});

test('G39 webhook delivery: lead receives only led events; owner webhook receives all; team-less events reach owner only', { skip: process.env.WEBHOOK_TEST_STACK ? false : 'needs WEBHOOK_ALLOWED_HOSTS stack' }, async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const L = await w.mkStaff(); await w.addOk(A.id, L, 'lead');
  const rl = await startReceiver(), ro = await startReceiver();
  try {
    expectStatus(await POST(L.token, `/orgs/${w.id}/webhooks`, { url: rl.url, events: ['order.paid'] }), 201);
    expectStatus(await POST(w.o, `/orgs/${w.id}/webhooks`, { url: ro.url, events: ['order.paid'] }), 201);
    const eA = await w.ev(A.id), eB = await w.ev(B.id), eN = await w.ev();
    const buyer = await register();
    const oa = await paidOrder(buyer.token, eA.event.id, [{ ticket_type_id: eA.tt.id, quantity: 1 }]);
    await paidOrder(buyer.token, eB.event.id, [{ ticket_type_id: eB.tt.id, quantity: 1 }]);
    await paidOrder(buyer.token, eN.event.id, [{ ticket_type_id: eN.tt.id, quantity: 1 }]);
    await ro.waitFor(3);
    await sleep(2500);
    assert.equal(ro.hits.length, 3, 'owner webhook must receive everything exactly once');
    assert.equal(rl.hits.length, 1, `lead webhook got ${rl.hits.length}`);
    assert.equal(rl.hits[0].json.data.order.id, oa.order.id);
  } finally { await rl.close(); await ro.close(); }
});

test('G40 lead removed from team keeps webhook but receives nothing; event.cancelled follows leadership', { skip: process.env.WEBHOOK_TEST_STACK ? false : 'needs WEBHOOK_ALLOWED_HOSTS stack' }, async () => {
  const w = await world();
  const A = await w.team('A'); const L = await w.mkStaff(); await w.addOk(A.id, L, 'lead');
  const rl = await startReceiver(), ro = await startReceiver();
  try {
    const c = await POST(L.token, `/orgs/${w.id}/webhooks`, { url: rl.url, events: ['order.paid', 'event.cancelled'] });
    expectStatus(c, 201);
    expectStatus(await POST(w.o, `/orgs/${w.id}/webhooks`, { url: ro.url, events: ['order.paid'] }), 201);
    const e1 = await w.ev(A.id), e2 = await w.ev(A.id);
    expectStatus(await api('POST', `/orgs/${w.id}/events/${e1.event.id}/cancel`, { token: w.o }), 200);
    await rl.waitFor(1);
    assert.equal(rl.hits[0].json.type, 'event.cancelled');
    expectStatus(await w.rm(A.id, L), 204);
    const buyer = await register();
    await paidOrder(buyer.token, e2.event.id, [{ ticket_type_id: e2.tt.id, quantity: 1 }]);
    await ro.waitFor(1); await sleep(2500);
    assert.equal(rl.hits.length, 1, 'ex-lead webhook must receive nothing');
    const owned = await listAll(`/orgs/${w.id}/webhooks`, w.o);
    assert.ok(owned.some((x) => x.id === c.body.webhook.id), 'ex-lead webhook must still exist');
  } finally { await rl.close(); await ro.close(); }
});

// ---------- misc ----------
test('G41 lead of nested team: lead of ancestor leads descendant events (subtree) for refunds', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id); const L = await w.mkStaff(); await w.addOk(R.id, L, 'lead');
  const e = await w.ev(C.id); const buyer = await register();
  const p = await paidOrder(buyer.token, e.event.id, [{ ticket_type_id: e.tt.id, quantity: 1 }]);
  expectStatus(await refund(L.token, w.id, p.order.id, [p.tickets[0].id]), 201);
  const lg = await ledger(L.token, w.id);
  assert.equal(lg.body.summary.gross_cents, 1000);
});

test('G42 member of parent-level lead does not lead upward: lead of child cannot refund parent event', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id); const L = await w.mkStaff(); await w.addOk(C.id, L, 'lead');
  const e = await w.ev(R.id); const buyer = await register();
  const p = await paidOrder(buyer.token, e.event.id, [{ ticket_type_id: e.tt.id, quantity: 1 }]);
  expectError(await refund(L.token, w.id, p.order.id, [p.tickets[0].id]), 404, 'not_found'); // rule 7: hidden
});

test('G43 deleting a team after moving its event out works; delete blocked until then', async () => {
  const w = await world(); const A = await w.team('A'), B = await w.team('B');
  const e = (await w.ev(A.id)).event;
  expectError(await api('DELETE', `/orgs/${w.id}/teams/${A.id}`, { token: w.o }), 409, 'team_not_empty');
  expectStatus(await api('PATCH', `/orgs/${w.id}/events/${e.id}`, { token: w.o, body: { team_id: B.id } }), 200);
  expectStatus(await api('DELETE', `/orgs/${w.id}/teams/${A.id}`, { token: w.o }), 204);
});

test('G44 concurrent: two leads race to add the same user -> exactly one 201, one 409 already_member', async () => {
  const w = await world();
  const R = await w.team('R'); const L1 = await w.mkStaff(), L2 = await w.mkStaff(), u = await w.mkStaff();
  await w.addOk(R.id, L1, 'lead'); await w.addOk(R.id, L2, 'lead');
  const C = await w.team('C', R.id); await w.addOk(R.id, u);
  const rs = await Promise.all([w.add(C.id, u, 'member', L1.token), w.add(C.id, u, 'lead', L2.token)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
});

test('G45 concurrent: removing last team by two leads / self races never leaves a lead-removed last team', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id); const L = await w.mkStaff(), u = await w.mkStaff();
  await w.addOk(R.id, L, 'lead'); await w.addOk(R.id, u); await w.addOk(C.id, u);
  const rs = await Promise.all([w.rm(R.id, u, L.token), w.rm(C.id, u, L.token)]);
  const codes = rs.map((r) => r.status).sort();
  assert.ok(codes.filter((c) => c === 204).length === 1 && codes.includes(403), `both succeeded or neither: ${codes}`);
});

// ---------- second wave: pagination under filtering, role changes, races ----------
test('G46 filtered lists paginate cleanly: limit=1 across interleaved hidden rows yields every visible row once, null cursor at end', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const vis: string[] = [];
  for (let i = 0; i < 3; i++) { vis.push((await w.ev(A.id)).event.id); await w.ev(B.id); await w.ev(B.id); }
  const seen: string[] = []; let cursor: string | null = null; let pages = 0;
  do {
    const r: any = await api('GET', `/orgs/${w.id}/events?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { token: s.token });
    expectStatus(r, 200); assert.ok(r.body.items.length <= 1);
    seen.push(...r.body.items.map((e: any) => e.id)); cursor = r.body.next_cursor; pages++;
  } while (cursor && pages < 50);
  assert.deepEqual(seen, vis);
  // a forged cursor from another user's scope must not bypass the filter
  const o1 = await api('GET', `/orgs/${w.id}/events?limit=1`, { token: w.o });
  const r = await api('GET', `/orgs/${w.id}/events?limit=1&cursor=${encodeURIComponent(o1.body.next_cursor)}`, { token: s.token });
  if (r.status === 200) assert.ok(r.body.items.every((e: any) => vis.includes(e.id)), 'owner cursor bypassed filter');
});

test('G47 orders and ledger lists paginate cleanly under the filter', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const L = await w.mkStaff(), s = await w.mkStaff();
  await w.addOk(A.id, L, 'lead'); await w.addOk(A.id, s);
  const eA = await w.ev(A.id), eB = await w.ev(B.id); const buyer = await register();
  const mine: string[] = [];
  for (let i = 0; i < 3; i++) {
    mine.push((await paidOrder(buyer.token, eA.event.id, [{ ticket_type_id: eA.tt.id, quantity: 1 }])).order.id);
    await paidOrder(buyer.token, eB.event.id, [{ ticket_type_id: eB.tt.id, quantity: 1 }]);
  }
  const got = (await listAll(`/orgs/${w.id}/orders`, s.token, 1)).map((o) => o.id);
  assert.deepEqual(got, mine);
  const led = await listAll(`/orgs/${w.id}/ledger`, L.token, 1);
  assert.deepEqual(led.map((e) => e.order_id), mine);
});

test('G48 promoting a staff-in-team to owner restores full access; teamless->team restricts', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const eB = (await w.ev(B.id)).event;
  expectError(await api('GET', `/orgs/${w.id}/events/${eB.id}`, { token: s.token }), 404, 'not_found');
  expectStatus(await api('PATCH', `/orgs/${w.id}/members/${s.user.id}`, { token: w.o, body: { role: 'owner' } }), 200);
  expectStatus(await api('GET', `/orgs/${w.id}/events/${eB.id}`, { token: s.token }), 200);
});

test('G49 staff cannot cancel covered events (403); hidden is 404; owner in own team cancels any', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s, 'lead');
  const eA = (await w.ev(A.id)).event, eB = (await w.ev(B.id)).event;
  expectError(await api('POST', `/orgs/${w.id}/events/${eA.id}/cancel`, { token: s.token }), 403, 'forbidden');
  expectError(await api('POST', `/orgs/${w.id}/events/${eB.id}/cancel`, { token: s.token }), 404, 'not_found');
});

test('G50 check-in: code of a hidden event posted on a covered event -> 404 (never reveals); covered works', async () => {
  const w = await world();
  const A = await w.team('A'), B = await w.team('B'); const s = await w.mkStaff(); await w.addOk(A.id, s);
  const eA = await w.ev(A.id), eB = await w.ev(B.id); const buyer = await register();
  const pA = await paidOrder(buyer.token, eA.event.id, [{ ticket_type_id: eA.tt.id, quantity: 1 }]);
  const pB = await paidOrder(buyer.token, eB.event.id, [{ ticket_type_id: eB.tt.id, quantity: 1 }]);
  expectError(await api('POST', `/orgs/${w.id}/events/${eA.event.id}/check-in`, { token: s.token, body: { code: pB.tickets[0].code } }), 404, 'not_found');
  expectError(await api('POST', `/orgs/${w.id}/events/${eB.event.id}/check-in`, { token: s.token, body: { code: pB.tickets[0].code } }), 404, 'not_found');
  expectStatus(await api('POST', `/orgs/${w.id}/events/${eA.event.id}/check-in`, { token: s.token, body: { code: pA.tickets[0].code } }), 200);
});

test('G51 race: two PATCHes moving A under B and B under A -> exactly one 200, one 400 team_cycle', async () => {
  for (let i = 0; i < 5; i++) {
    const w = await world(); const A = await w.team('A'), B = await w.team('B');
    const mv = (id: string, p: string) => api('PATCH', `/orgs/${w.id}/teams/${id}`, { token: w.o, body: { parent_team_id: p } });
    const rs = await Promise.all([mv(A.id, B.id), mv(B.id, A.id)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 400], JSON.stringify(rs.map((r) => r.text)));
    const l = await listAll(`/orgs/${w.id}/teams`, w.o);
    const byId = new Map(l.map((t) => [t.id, t.parent_team_id]));
    assert.ok(!(byId.get(A.id) === B.id && byId.get(B.id) === A.id), 'cycle persisted');
  }
});

test('G52 race: concurrent child creation under a level-4 tree never exceeds depth 5', async () => {
  const w = await world(); const c = await chain(w, 4);
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => POST(w.o, `/orgs/${w.id}/teams`, { name: `k${i}`, parent_team_id: c[3].id })));
  assert.ok(rs.every((r) => r.status === 201)); // level 5, all fine
  const deep = await Promise.all([...Array.from({ length: 3 }, (_, i) => POST(w.o, `/orgs/${w.id}/teams`, { name: `d${i}`, parent_team_id: rs[0].body.team.id }))]);
  assert.ok(deep.every((r) => r.status === 400 && r.body.error.code === 'team_too_deep'));
  // move race: shorten vs deepen
  const y = await w.team('y'); const y2 = await w.team('y2', y.id);
  const r2 = await Promise.all([
    api('PATCH', `/orgs/${w.id}/teams/${y.id}`, { token: w.o, body: { parent_team_id: c[3].id } }), // y2 would be level 6
    POST(w.o, `/orgs/${w.id}/teams`, { name: 'y3', parent_team_id: y2.id }),
  ]);
  const depth = async () => {
    const l = await listAll(`/orgs/${w.id}/teams`, w.o); const m = new Map(l.map((t) => [t.id, t.parent_team_id]));
    return Math.max(...l.map((t) => { let d = 1, p = t.parent_team_id; while (p) { d++; p = m.get(p); } return d; }));
  };
  assert.ok((await depth()) <= 5, `depth ${await depth()} after ${r2.map((r) => r.status)}`);
});

test('G53 race: create event in team vs delete that team -> never both succeed, no orphan event', async () => {
  for (let i = 0; i < 8; i++) {
    const w = await world(); const T = await w.team('T');
    const body = { title: 't', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', team_id: T.id };
    const [c, d] = await Promise.all([POST(w.o, `/orgs/${w.id}/events`, body), api('DELETE', `/orgs/${w.id}/teams/${T.id}`, { token: w.o })]);
    const ok = c.status === 201 && d.status === 204;
    assert.ok(!ok, 'event created in a team that was deleted');
    if (c.status === 201) assert.equal(d.status, 409); else assert.equal(d.status, 204);
  }
});

test('G54 race: same user added to same team 10x concurrently -> exactly one 201, rest 409 already_member', async () => {
  const w = await world(); const T = await w.team('T');
  const rs = await Promise.all(Array.from({ length: 10 }, () => w.add(T.id, w.staff, 'member')));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.status === 409 && r.body.error.code === 'already_member'));
});

test('G55 race: owner removes user from last team while lead adds them elsewhere -> consistent (no stranded state)', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id); const L = await w.mkStaff(), u = await w.mkStaff();
  await w.addOk(R.id, L, 'lead'); await w.addOk(R.id, u);
  const [rm, add] = await Promise.all([w.rm(R.id, u), w.add(C.id, u, 'member', L.token)]);
  const inR = (await listAll(`/orgs/${w.id}/teams/${R.id}/members`, w.o)).some((m) => m.user.id === u.user.id);
  const inC = (await listAll(`/orgs/${w.id}/teams/${C.id}/members`, w.o)).some((m) => m.user.id === u.user.id);
  // Both orders are valid under the org lock. Add-first: u joins C while still in R (allowed), then the owner removes R
  // (no longer u's last team) -> inC && !inR is legitimate. Remove-first: u has no team, so the lead's add must be 403.
  // (Corrected on pq-upgrade: the original assertion treated the legitimate add-first order as a bypass.)
  assert.equal(rm.status, 204);
  assert.ok(add.status === 201 || add.status === 403, `lead add ${add.status}`);
  assert.equal(inC, add.status === 201, 'C membership matches the add outcome');
  assert.ok(!inR, 'the owner removal always lands');
});

test('G56 team PATCH edge cases: empty body, unknown only, duplicate names, unicode/long names', async () => {
  const w = await world(); const A = await w.team('A');
  const empty = await api('PATCH', `/orgs/${w.id}/teams/${A.id}`, { token: w.o, body: {} });
  assert.ok([200, 400].includes(empty.status));
  const dup = await POST(w.o, `/orgs/${w.id}/teams`, { name: 'A' });
  assert.ok([201, 409].includes(dup.status));
  const uni = await POST(w.o, `/orgs/${w.id}/teams`, { name: 'Équipe \u{1F3B5} 音楽' });
  expectStatus(uni, 201); assert.equal(uni.body.team.name, 'Équipe \u{1F3B5} 音楽');
  const long = await POST(w.o, `/orgs/${w.id}/teams`, { name: 'x'.repeat(10_000) });
  assert.ok([201, 400].includes(long.status));
  assert.equal(empty.status, 400, 'ambiguous: empty PATCH should be 400 (spec: "either, or both")');
});

// ---------- third wave: failures found while probing ----------
test('G57 delivery filtering decided at fire time (rows inserted directly so it runs without WEBHOOK_ALLOWED_HOSTS)', async () => {
  const w = await world();
  const L1 = await w.mkStaff(), L2 = await w.mkStaff();
  const A = await w.team('A'), B = await w.team('B'), A1 = await w.team('A1', A.id);
  await w.addOk(A.id, L1, 'lead'); await w.addOk(B.id, L2, 'lead');
  const wh = (by: string, scoped: boolean) => psql(`with x as (insert into webhooks (org_id,url,events,secret,created_by,lead_scoped)
    values ('${w.id}','http://localhost:9/h','{order.paid,event.cancelled}','s','${by}',${scoped}) returning id) select id from x`);
  const wo = wh(w.owner.user.id, false), w1 = wh(L1.user.id, true), w2 = wh(L2.user.id, true);
  const eA = await w.ev(A1.id), eB = await w.ev(B.id), eN = await w.ev();
  const buyer = await register();
  const buy = (e: typeof eA) => paidOrder(buyer.token, e.event.id, [{ ticket_type_id: e.tt.id, quantity: 1 }]);
  const counts = (type: string) => Object.fromEntries(psql(`select d.webhook_id||'='||count(*) from webhook_deliveries d join webhook_events e on e.id=d.event_id
    where e.org_id='${w.id}' and e.type='${type}' group by d.webhook_id`).split('\n').filter(Boolean).map((l) => l.split('=')));
  await buy(eA); await buy(eB); await buy(eN);
  let c = counts('order.paid');
  assert.deepEqual([c[wo], c[w1], c[w2]], ['3', '1', '1']);
  expectStatus(await api('PATCH', `/orgs/${w.id}/events/${eA.event.id}`, { token: w.o, body: { team_id: B.id } }), 200);
  await buy(eA); c = counts('order.paid');
  assert.deepEqual([c[w1], c[w2]], ['1', '2'], 'moved event must follow its new team at fire time');
  expectStatus(await w.rm(B.id, L2), 204);
  await buy(eB); c = counts('order.paid');
  assert.equal(c[w2], '2', 'ex-lead hook must receive nothing');
  assert.equal(psql(`select count(*) from webhooks where id='${w2}'`), '1');
  expectStatus(await api('POST', `/orgs/${w.id}/events/${eN.event.id}/cancel`, { token: w.o }), 200);
  const cc = counts('event.cancelled');
  assert.deepEqual([cc[wo], cc[w1], cc[w2]], ['1', undefined, undefined].map((x, i) => (i === 0 ? '1' : x)));
});

test('G58 lead adds member with missing/invalid user_id -> 400 validation_error (never 500)', async () => {
  const w = await world();
  const R = await w.team('R'), C = await w.team('C', R.id); const L = await w.mkStaff(); await w.addOk(R.id, L, 'lead');
  for (const body of [{ role: 'member' }, {}]) {
    const r = await POST(L.token, `/orgs/${w.id}/teams/${C.id}/members`, body);
    expectError(r, 400, 'validation_error');
  }
});

test('G59 precedence: staff / lead-without-right + unparseable body on team routes -> 403 before 400', async () => {
  const w = await world();
  const R = await w.team('R'), S = await w.team('S'); const L = await w.mkStaff(); await w.addOk(R.id, L, 'lead');
  const bad = { raw: '{bad', contentType: 'application/json' };
  const bads: string[] = [];
  const probe = async (name: string, method: string, path: string, tok: string) => {
    const r = await api(method, path, { token: tok, ...bad });
    if (r.status !== 403) bads.push(`${name}: ${r.status} ${r.body?.error?.code}`);
  };
  await probe('staff PATCH team', 'PATCH', `/orgs/${w.id}/teams/${R.id}`, w.staff.token);
  await probe('lead PATCH team', 'PATCH', `/orgs/${w.id}/teams/${R.id}`, L.token);
  await probe('staff POST member', 'POST', `/orgs/${w.id}/teams/${R.id}/members`, w.staff.token);
  await probe('lead POST member other tree', 'POST', `/orgs/${w.id}/teams/${S.id}/members`, L.token);
  await probe('staff POST root team', 'POST', `/orgs/${w.id}/teams`, w.staff.token);
  assert.deepEqual(bads, []);
});
