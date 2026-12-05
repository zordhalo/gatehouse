# Addendum A (Teams): access layer and route-by-route impact

Research only. Nothing under `src/` was changed. Table and column names for teams (`teams`, `team_members`, `parent_team_id`, `events.team_id`, `webhooks.created_by`) are placeholders until `r-datamodel` fixes them.

Actors used below:
- **O** org owner. **S0** staff in no team. **SC** staff in teams, event is covered. **SN** staff in teams, event not covered.
- **LL** lead who leads the event. **LC** lead (or member) who covers the event but does not lead it. Outsider **X** (non-member) is always 404 inside an org, as today. **B** buyer.
- "can see" = O, S0, or `team_id` null, or `team_id` in the user's covered set.

## 1. Route matrix

Precedence everywhere: 401 (hook) > 404 > 403 > 400 > 409. "404 event" means the event is missing, in another org, or not visible to the caller (same body, no oracle).

### Unchanged (teams do not touch them)
`POST /api/auth/register|login|logout`, `GET /api/me`, `GET /api/health`, `POST /api/orgs`, `GET /api/orgs`, `GET /api/orgs/:orgId` (org:member), `GET /api/orgs/:orgId/members` (org:member), `POST|PATCH|DELETE /api/orgs/:orgId/members...` (owner), `GET /api/events`, `GET /api/events/:eventId`, `GET /api/events/:eventId/cover`, `POST /api/events/:eventId/orders`, waitlist x3, `GET /api/me/orders`, `GET /api/me/tickets`. Rule 9: public routes and buyer access stay as is. One side effect: `eventDto` gains `team_id`, so public event routes and the `event.cancelled` webhook payload also show it ("returned on every event object").
One real change in the members routes: `DELETE /members/:userId` must also delete that user's team memberships in this org inside the same tx (addendum: "Removing a user from the org removes them from all its teams"). `src/orgs/routes.ts:105-119`.

### Events, ticket types, attendees, covers (all `org:member` today)

| Route | After the addendum | Failure order |
|---|---|---|
| `POST /orgs/:o/events` | O: any team or none. S0: any team of the org or none. Staff in teams: none, or a team they cover. Body gains `team_id` (string, null, or absent). | org 404 -> `team_id` not a team of this org 404 -> staff in teams naming an uncovered team 403 -> body 400 -> 409. Needs a lenient pre-read of `team_id` before `bodyObject` validation (see section 4). |
| `GET /orgs/:o/events` | Filtered list: O and S0 see all; staff in teams see `team_id is null or team_id in covered`. | none |
| `GET /orgs/:o/events/:e` | Same visibility as the list. | 404 event |
| `PATCH /orgs/:o/events/:e` | Any field except `team_id`: anyone who can see the event (as today, staff allowed). `team_id` change: O, or leads the current team AND the new (non-null) team. | 404 event -> new team not in org 404 -> `team_id` change not allowed 403 -> body 400 -> cancelled 409 |
| `POST .../publish` | Anyone who can see it. | 404 event |
| `POST .../cancel` | Owner only (unchanged). | 404 event -> staff 403 |
| `POST .../ticket-types`, `PATCH .../ticket-types/:tt` | Anyone who can see the event. | 404 event (then 404 tt) -> 400 -> 409 |
| `POST .../check-in` | Anyone who can see the event. | 404 event -> 400 -> 404 code / 409 |
| `GET .../attendees` (+`?q=`) | Anyone who can see the event. List is per event, so the 404 is the filter. | 404 event |
| `GET .../attendees.csv` | Same. | 404 event |
| `POST .../attendees/import` | Same, and the 404 must come before the stream is read (already true: `orgEvent` is the first call, access hook runs before parsing). | 404 event -> 413 -> 400 -> 409 |
| `PUT .../cover` | Same. | 404 event -> 413 -> 400 -> 409 |

### Orders, refunds, ledger

| Route | Today | After | Failure order |
|---|---|---|---|
| `GET /api/orders/:orderId` (auth) | buyer, or any org member | buyer (unchanged, wins first), or O, or staff who can see the order's event | 404 for everyone else, including a member who cannot see the event |
| `POST /api/orders/:id/pay`, `/cancel` | buyer; member gets 403 | buyer; a member who can see the event still gets 403; a member who cannot see it now gets **404** (was 403) | 404 -> 403 -> 400 -> 409 |
| `GET /orgs/:o/orders` | all org orders | O, S0: all. Staff in teams: orders whose event is covered. Needs a join to `events`. | none |
| `POST /orgs/:o/orders/:id/refunds` | owner (403 for staff) | O always. Lead who leads the order's event. Everyone else 403. Event not visible: 404. Staff with no team (can see, cannot lead): 403 as before. | order unknown 404 -> event not visible 404 -> not O/leader 403 -> key/body 400 -> state 409 |
| `GET /orgs/:o/ledger` | org:owner | O: all entries (unchanged query). Lead: entries whose order's event is led, and `summary` over the same set. S0 and member-only staff: 403 (hook, before query parsing, as today). | 404 org -> 403 -> 400 (limit/cursor) |

### Webhooks (all `org:owner` today)

| Route | After | Failure order |
|---|---|---|
| `POST /orgs/:o/webhooks` | O or any lead (a staff member leading at least one team). Stored with `created_by`. | 404 org -> 403 (staff who leads nothing) -> 400 |
| `GET /orgs/:o/webhooks` | O: all webhooks of the org. Lead: only `created_by = me`. | 403 for non-leads |
| `DELETE /orgs/:o/webhooks/:w` | O: any in org. Lead: own only; another user's (or an owner's) webhook is **404**. | 403 non-lead (hook) -> 404 |
| `GET /orgs/:o/webhooks/:w/deliveries` | same visibility as delete | same |
| Delivery fan-out (`emit`/`emitMany`) | see section 3 | |

### New team routes (for completeness; owned by another researcher)

| Route | Access | Failure order |
|---|---|---|
| `POST /orgs/:o/teams` | no parent: O only. With parent: O, or leads the parent (parent in `led` set, which includes "lead of an ancestor"). | org 404 -> parent not in org 404 -> 403 -> 400 (`team_too_deep`) |
| `GET /orgs/:o/teams`, `GET .../teams/:t/members` | any org member, **unfiltered** (spec says any member; teams are not hidden by rule 4). | team of other org 404 |
| `PATCH|DELETE .../teams/:t` | O only: declare `org:member`, look up the team (404), then `requireOwner` (403), same pattern as `target()` in `src/orgs/routes.ts:76`. | 404 -> 403 -> 400 -> 400 `team_cycle`/`team_too_deep` -> 409 `team_not_empty` |
| `POST .../teams/:t/members` | O, or lead whose led set contains `t`. Lead limit: target must already be in a team of the subtree of the led ancestor (section 4 and Open questions). | team 404 -> `user_id` not an org member 404 (rule 1) -> 403 -> 400 (role) -> 409 `already_member` |
| `DELETE .../teams/:t/members/:u` | O, or lead whose led set contains `t`; a lead cannot remove a user from their last team (incl. themselves). | team 404 -> user not in team 404 -> 403 |

## 2. Scope design

One per-request object, computed in the existing `onRequest` org branch (`src/http/access.ts:49-53`), in the same round trip as the membership probe.

```ts
// src/http/scope.ts
export interface Scope {
  role: Role;
  all: boolean;            // owner, or staff in no team (rule 3): sees every event
  covered: Set<string>;    // team ids in the subtree of any team the user belongs to (only read when !all)
  led: Set<string>;        // team ids in the subtree of any team the user leads
}
export const ownerScope = (): Scope => ({ role: 'owner', all: true, covered: new Set(), led: new Set() });

export const canSeeEvent = (s: Scope, teamId: string | null) => s.all || teamId === null || s.covered.has(teamId);
/** Owner leads everything (refund, move). Nobody else leads a team-less event. */
export const leadsEvent  = (s: Scope, teamId: string | null) => s.role === 'owner' || (teamId !== null && s.led.has(teamId));
export const isLead      = (s: Scope) => s.role === 'owner' || s.led.size > 0;   // gate for ledger and webhooks
```

Rule 5 and rule 7 are both subtree membership, so one query returns both sets (depth is capped at 5, so the recursion is at most 5 steps; needs an index on `teams(parent_team_id)` and `team_members(user_id)`):

```sql
select m.role, s.id as team_id, s.led
from memberships m
left join lateral (
  with recursive sub(lead, id) as (
    select tm.role = 'lead', t.id
      from team_members tm join teams t on t.id = tm.team_id
     where tm.user_id = m.user_id and t.org_id = m.org_id
    union all
    select s.lead, c.id from sub s join teams c on c.parent_team_id = s.id)
  select id, bool_or(lead) as led from sub group by id
) s on m.role = 'staff'            -- owners skip the CTE entirely
where m.org_id = ${orgId} and m.user_id = ${userId}
```
Sketch, to be run once against real tables. Zero team rows for a staff member means `all = true` (rule 3, and it also covers "leaves last team"). Owner: constant scope, no CTE cost. A team and event in the same org is guaranteed by `team_id` validation on write, so no org filter is needed on events.

Where and cost:
- Hook: replace `deps.membership()` by `deps.access(orgId, userId): Promise<{role, scope} | null>` (or keep `membership` and add an optional `scope`; `src/app.test.ts:28` builds `AccessDeps` by hand, so keep the old method working or update the mock). Set `req.org = { id, role, scope }`. Eager, not lazy: one query per org request, which is the same count as today for owners and staff in no team (the lateral returns one row with null team); lazy would only save the CTE for the members/teams/org GET routes and adds a way to forget `await`.
- Add access kind `'org:lead'`: after the membership step, `if (access === 'org:lead' && !isLead(scope)) throw forbidden()`. Used by ledger and all four webhook routes, so staff who lead nothing keep getting 403 before body parsing, like `org:owner` does now. `onRoute` check `orgRoute !== access.startsWith('org:')` already accepts it.
- Cursors: scope string stays the org id. The cursor is just a seq, so replaying one across users cannot leak anything; optionally append the user id for lists that are filtered per user (events, orders, ledger, webhooks).
- Race: scope is a snapshot at request arrival, same stance as D49 for roles. A team change committing during a request is not re-checked inside the event/order lock chain. Acceptable; say so in DECISIONS.

SQL fragment builder (postgres.js v4 nested fragments, arrays cast like the rest of the code, `= any(${ids}::text[])`):

```ts
import type { Sql, Tx } from '../db.ts';
type Q = Sql | Tx;
/** `col` is a fragment, e.g. q`e.team_id`. True fragment for owners and team-less staff. */
export const visibleSql = (q: Q, s: Scope, col: any) =>
  s.all ? q`true` : q`(${col} is null or ${col} = any(${[...s.covered]}::text[]))`;
export const ledSql = (q: Q, s: Scope, col: any) =>
  s.role === 'owner' ? q`true` : q`${col} = any(${[...s.led]}::text[])`;   // null team never matches: nobody leads it
```
Usage:
```ts
// events list
sql`select * from events e where e.org_id = ${orgId} and ${visibleSql(sql, scope, sql`e.team_id`)} and e.seq > ${after} order by e.seq limit ${limit + 1}`
// org orders: join only when needed, so the owner path keeps today's plan (perf test is 100 events, 5,000 ledger rows)
scope.all ? <today's query>
          : sql`select o.* from orders o join events e on e.id = o.event_id where o.org_id = ${orgId} and ${visibleSql(...)} and o.seq > ${after} order by o.seq limit ${limit + 1}`
// ledger, rows and summary in the same repeatable-read snapshot, both with the same filter
const f = (tx) => scope.role === 'owner' ? tx`true` : tx`l.order_id in (select o.id from orders o join events e on e.id = o.event_id where o.org_id = ${orgId} and ${ledSql(tx, scope, tx`e.team_id`)})`;
tx`select l.* from ledger l where l.org_id = ${orgId} and ${f(tx)} and l.seq > ${after} order by l.seq limit ${limit + 1}`
tx`select coalesce(sum(l.amount_cents) filter (where l.type='payment'),0)::bigint as gross, ... from ledger l where l.org_id = ${orgId} and ${f(tx)}`
```
Ledger has no `event_id`; the join through `orders` is fine for the lead path (`ledger_one_payment_per_order`, `orders_event` indexes). Denormalising `event_id` onto `ledger` is optional and awkward: the table is append-only by trigger (`migrations/006`), so a backfill needs the trigger dropped and recreated. Do it only if a lead-ledger load test is slow. `postgres.js` caveat: a fragment must be built from the same `tx` object it is embedded in inside `sql.begin`.

## 3. Shared-function changes ("fix shared functions, not callers")

1. **One event loader.** `loadEvent()` (`src/events/routes.ts:36-42`) and `orgEvent()` (`src/attendees/routes.ts:20-25`) are duplicates; covers import the second. Replace both with one exported `orgEvent(sql, req)` in `src/http/scope.ts`:
   ```ts
   export async function orgEvent(sql: Sql, req: FastifyRequest) {
     const id = (req.params as any).eventId as string;
     const [ev] = ID_RE.test(id) ? await sql`select * from events where id = ${id} and org_id = ${req.org!.id}` : [];
     if (!ev || !canSeeEvent(req.org!.scope, ev.team_id)) throw notFound();
     return ev;
   }
   ```
   (`select *` is what `loadEvent` needs; `orgEvent` callers only read id, org_id, status, so a wider row is harmless.) That single change covers get, patch, publish, cancel, ticket types x2, check-in, attendees, csv, import, cover: 11 handlers, zero edits to their bodies. `loadEvent`'s local closure goes away; attendee/cover imports repoint.
2. **`orderAccess()`** (`src/orders/routes.ts:86-95`): keep buyer first. For non-buyers it needs the event's team and the caller's scope in the order's org (not `req.org`, this route is `auth`). Make it `select o.*, e.team_id, m.role as caller_role from orders o join events e on e.id = o.event_id left join memberships m ...`; then:
   ```ts
   if (o.user_id === uid) return { o, who: 'buyer' };
   if (!o.caller_role) throw notFound();
   const scope = o.caller_role === 'owner' ? ownerScope() : await loadScope(sql, o.org_id, uid);   // one more query, staff only
   if (!canSeeEvent(scope, o.team_id)) throw notFound();
   return { o, who: 'member', scope };
   ```
   pay/cancel then keep `if (who !== 'buyer') throw forbidden()`: a member who sees the event gets 403 (still), one who does not now gets 404 because `orderAccess` threw first. GET needs no change. `loadScope(sql, orgId, userId)` is the same SQL as the hook, exported so both use it.
3. **Refunds** (`src/refunds/routes.ts:29-31`): replace the `known` probe with `select o.id, e.team_id from orders o join events e on e.id = o.event_id where o.id = ${orderId} and o.org_id = ${orgId}`; `!row || !canSeeEvent` -> 404; `!leadsEvent(scope, row.team_id)` -> 403 (replaces `requireOwner`). The locked body is unchanged; `emit` change below.
4. **Ledger** (`src/refunds/routes.ts:90-103`): access `org:lead`; apply `f(tx)` to both statements.
5. **Webhooks routes**: access `org:lead` x4; insert sets `created_by = req.user.id`; list adds `(${isOwner} or created_by = ${me})`; delete and deliveries add the same predicate to the existing `where` (a miss is already a 404, so another user's webhook falls out for free).
6. **`emit` / `emitMany`** (`src/orders/core.ts:41-57`): add `eventId` parameter. Fan-out becomes event-aware:
   ```sql
   with recursive anc(id) as (
     select team_id from events where id = ${eventId} and team_id is not null
     union all select t.parent_team_id from teams t join anc on t.id = anc.id where t.parent_team_id is not null),
   subs as (
     select w.id from webhooks w
     left join memberships m on m.org_id = w.org_id and m.user_id = w.created_by
     where w.org_id = ${orgId} and ${type} = any(w.events)
       and (w.created_by is null or m.role = 'owner'
            or exists (select 1 from team_members tm where tm.user_id = w.created_by and tm.role = 'lead' and tm.team_id in (select id from anc))))
   ...rest unchanged
   ```
   `created_by is null` = pre-addendum webhooks (receive everything, as before). Owner-created = receives everything. A lead's webhook receives only events it currently leads, which gives "keeps webhooks, receives nothing until they lead events again" with no cleanup job. A webhook whose creator was removed from the org matches nothing (no membership row): safer than today, flag it. All six call sites already hold an event id: `src/orders/core.ts:99` (`p.event.id`), `:138` (`ev.id`), `src/orders/routes.ts:120` (`o.event_id`), `src/refunds/routes.ts:81` (order's `event_id`, add to the select), `src/events/cancel.ts:51,55` (`ev.id`), `src/attendees/routes.ts:59` (`ev.id`). The outbox stays one statement in the caller's tx, so exactly-once is untouched.
7. **`eventDto`** (`src/events/dto.ts:3`): add `team_id: e.team_id ?? null`.

## 4. Precedence decisions

- **Staff cannot see event, any route: 404** (rule 8), including PATCH. It is raised inside `orgEvent`, before role, body and state checks.
- **Can see the event, may not change `team_id`: 403**, after the 404s, before body validation. Spec: "Anyone else gets 403 if they can see the event."
- **Order of the three checks on PATCH `team_id`:** event 404 -> new `team_id` not a team of the org 404 (explicit in "Events and teams") -> 403 -> 400/409. To honour 404 > 400 the handler reads `team_id` leniently before full validation: `const raw = isPlainObject(req.body) ? req.body.team_id : undefined`; a string is looked up (not found or not an ID_RE match: 404); `null` or absent needs no lookup; any other type is a 400 raised later with the other validation errors. Same pre-read on event create.
- **Same `team_id` sent as the current one: treated as no change**, no 403. (Text says "Changing ... needs"; resending the same value is not a change.) `null` on an event that already has no team: also no change. Write a DECISIONS entry.
- **Lead refunds an order for an event they cover but do not lead: 403.** They can see it, so 404 would lie; spec rule 5 limits refunds to led events. Staff with no team (covers everything, leads nothing): 403, as before. Event not visible (staff in teams, other team's event): 404, which beats the 403.
- **Staff pays or cancels another buyer's order: member who sees the event 403 (unchanged), member who cannot see it 404 (changed from 403).** Rule 8 names orders explicitly.
- **Buyer who is also staff with no visibility of the event:** buyer path runs first and succeeds (rule 9). This ordering in `orderAccess` is load-bearing.
- **Ledger, non-lead staff: 403** from the hook, before `limit`/`cursor` are parsed (today's behaviour for `org:owner`). A lead who leads a team with zero events: 200, empty items, zeroed summary.
- **Webhooks, staff who leads nothing: 403** from the hook, including DELETE of an unknown id (matches today: `org:owner` 403 beats the lookup). **Lead deleting or reading deliveries of another user's webhook (owner's or another lead's): 404.** Justification: the text says a lead "only sees and deletes their own", and the base spec rule is that a resource the caller may not see is 404, not 403. **Owner:** lists and deletes every webhook in the org, leads' included (rule 2, "full access to everything").
- **Create event as staff in teams naming an uncovered team: 403** (the team exists and teams are visible to all members, so no 404). Unknown or foreign-org team: 404 first.
- **Team add-member by lead:** user not an org member 404 (rule 1) before the 403 checks; lead adding a user who is in no team, or only in teams outside the led subtree, 403; already in team 409 `already_member` last (whatever the role).
- **Team remove-member:** team 404, then user-not-in-team 404, then 403 (lead removing someone from their last team, or a plain staff caller). This keeps 404 > 403 even though it reveals team membership to callers who then get 403; teams and members are readable by every org member anyway.
- **Event routes that stay owner-only (`cancel`)** keep `loadEvent` then `requireOwner`: invisible event is 404 for staff, visible is 403.

## 5. Grep list: places that assume "org member => sees all events"

Found by reading every `from events|orders|tickets|ledger` and every `req.org`/`requireOwner` use in `src/` (non-test).

- `src/http/access.ts:49-53` membership probe returns only a role; no scope. `:63-65` `requireOwner` is the only role gate.
- `src/services/auth.ts:14-16` `membership()` selects role only.
- `src/events/routes.ts:36-42` `loadEvent`: `where id and org_id` only (feeds get, patch, publish, cancel, both ticket-type routes).
- `src/events/routes.ts:55-56` event insert has no `team_id`; `:63` list `where org_id = ... and seq > ...`; `:95` PATCH `update events set ${tx(changes)}` has no team handling.
- `src/attendees/routes.ts:20-25` `orgEvent`: org filter only (feeds check-in `:52`, attendees `:71`, csv `:85`, import `:102`, covers `src/covers/routes.ts:20`). Queries at `:62`, `:77-80`, `:89-91` are keyed by the already-checked event id, fine once `orgEvent` is fixed.
- `src/orders/routes.ts:86-95` `orderAccess`: any `caller_role` is "member"; consumers `:98`, `:128`, `:142`.
- `src/orders/routes.ts:171-176` org orders list: `where org_id`.
- `src/refunds/routes.ts:29-31` refund lookup `org_id` only, then `requireOwner`; `:90-103` ledger rows (`:96`) and summary (`:99`) are org-wide.
- `src/webhooks/routes.ts:20` all four routes `org:owner`; `:31-32` insert without creator; `:39-40` list `where org_id`; `:46` delete `where id and org_id`; `:53` deliveries `where id and org_id`.
- `src/orders/core.ts:41-57` `emit`/`emitMany` select every org webhook subscribed to the type (callers listed in section 3.6).
- `src/orgs/routes.ts:105-119` member removal leaves nothing behind for teams; `:85-103` PATCH role has no team effect (fine).
- `src/events/dto.ts:3-8` no `team_id`.
- Not affected and verified: `src/events/cancel.ts` (runs after the owner/visibility check, locks by event id), `src/waitlist/routes.ts`, `/api/me/*`, the sweeper/background services (no user context), `webhooks/worker.ts:77` (delivers whatever `emit` queued).
- Tests to revisit: `src/app.test.ts:19-30` mocks `AccessDeps.membership`; any test asserting staff pay/cancel 403 on an unrelated order still holds only for staff who see the event.

## 6. Open questions

1. **Owner's webhook list scope.** Recommend owners see all org webhooks including leads' (rule 2). The text only says leads see their own.
2. **Lead add-member subtree.** "A lead can only add users who are already in a team of that subtree." Recommend: the subtree of a team the lead leads that contains the target team (not the target team's own subtree). The narrower reading would stop a Toronto lead moving a Music member into Sports.
3. **Webhook ownership stored vs derived.** Derived at fire time (above) makes owner promotion/demotion and removal consistent but changes behaviour for webhooks of removed owners (they stop firing). Stored `scope` flag at creation avoids that. Pick before the migration.
4. **Same-value `team_id` PATCH** as no-op (section 4); confirm.
5. **Membership removal races.** Scope is a request-arrival snapshot; a lead removed mid-request still completes. Same as D49. Confirm acceptable.
6. **Public `team_id` exposure.** Spec says every event object; public routes will show it. Opaque id, low risk, but it is a change to public responses.
7. **Does staff-in-teams `GET /teams` list everything?** Spec: "Any org member"; rule 4 only restricts events. Recommend unfiltered.
8. **Event create precedence with an invalid body and an unknown `team_id`.** 404 first per precedence; needs the lenient pre-read. Cheap, but easy to get wrong in the validator.
