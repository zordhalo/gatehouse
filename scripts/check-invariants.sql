-- Every query returns zero rows when the data is healthy. Run:
--   docker compose exec -T db psql -U gatehouse -d gatehouse -At -f - < scripts/check-invariants.sql
-- Steps 05+ (refunds, waitlist, check-in) extend this file; never weaken a check to make it pass.

-- I1 held counter equals the units in pending orders.
select 'I1 held drift' as inv, t.id, t.held, coalesce(p.n, 0) as pending_units
from ticket_types t
left join (select oi.ticket_type_id, sum(oi.quantity) n from order_items oi join orders o on o.id = oi.order_id
           where o.status = 'pending' group by 1) p on p.ticket_type_id = t.id
where t.held <> coalesce(p.n, 0);

-- I2 sold counter equals live (not void) tickets.
select 'I2 sold drift' as inv, t.id, t.sold, coalesce(k.n, 0) as live_tickets
from ticket_types t
left join (select ticket_type_id, count(*) n from tickets where status <> 'void' group by 1) k on k.ticket_type_id = t.id
where t.sold <> coalesce(k.n, 0);

-- I3 never oversold (the CHECK enforces it; this catches a dropped constraint).
select 'I3 oversold' as inv, id, quantity, sold, held from ticket_types where sold + held > quantity or sold < 0 or held < 0;

-- I4 every paid order with a price has exactly one payment ledger row of its total; free orders have none.
select 'I4 payment ledger' as inv, o.id, o.total_cents, count(l.*) as rows, sum(l.amount_cents) as amount
from orders o left join ledger l on l.order_id = o.id and l.type = 'payment'
where o.paid_at is not null
group by o.id, o.total_cents
having (o.total_cents > 0 and (count(l.*) <> 1 or sum(l.amount_cents) <> o.total_cents))
    or (o.total_cents = 0 and count(l.*) <> 0);

-- I5 unpaid orders own no tickets; paid orders own one ticket per unit bought.
select 'I5 ticket count' as inv, o.id, o.status, coalesce(k.n, 0) as tickets, i.units
from orders o
join (select order_id, sum(quantity) units from order_items group by 1) i on i.order_id = o.id
left join (select order_id, count(*) n from tickets group by 1) k on k.order_id = o.id
where (o.paid_at is null and coalesce(k.n, 0) <> 0) or (o.paid_at is not null and coalesce(k.n, 0) <> i.units);

-- I6 the sweeper keeps up: nothing pending more than 5 s past its hold.
select 'I6 stale hold' as inv, id, expires_at from orders
where status = 'pending' and expires_at < clock_timestamp() - interval '5 seconds';

-- I7 refunded_cents per org equals the price of every voided ticket of a paid, priced order.
select 'I7 refunded vs void' as inv, coalesce(l.org_id, t.org_id), coalesce(l.r, 0) as ledger_refunds, coalesce(t.r, 0) as void_ticket_cents
from (select org_id, sum(amount_cents) r from ledger where type = 'refund' group by 1) l
full join (select o.org_id, sum(t.price_cents) r from tickets t join orders o on o.id = t.order_id
           where t.status = 'void' and o.paid_at is not null and o.total_cents > 0 group by 1) t on t.org_id = l.org_id
where coalesce(l.r, 0) <> coalesce(t.r, 0);

-- I8 every refund of a priced order has exactly its ledger entry; refunds never exceed the payment.
select 'I8 refund ledger' as inv, r.id, r.amount_cents from refunds r join orders o on o.id = r.order_id
where o.total_cents > 0 and (select count(*) from ledger l where l.refund_id = r.id and l.amount_cents = r.amount_cents) <> 1;
select 'I8 over-refunded' as inv, order_id, sum(amount_cents) filter (where type = 'refund') as refunded
from ledger group by order_id
having coalesce(sum(amount_cents) filter (where type = 'refund'), 0) > coalesce(sum(amount_cents) filter (where type = 'payment'), 0);

-- I9 order status agrees with its tickets.
select 'I9 status vs tickets' as inv, o.id, o.status, c.v as void, c.n as live
from orders o left join (select order_id, count(*) filter (where status = 'void') v, count(*) filter (where status <> 'void') n
                          from tickets where order_id is not null group by order_id) c on c.order_id = o.id
where o.status in ('refunded', 'partially_refunded', 'paid') and (
      (o.status = 'refunded' and (coalesce(c.n, 0) > 0 or coalesce(c.v, 0) = 0))
   or (o.status = 'partially_refunded' and (coalesce(c.n, 0) = 0 or coalesce(c.v, 0) = 0))
   or (o.status = 'paid' and coalesce(c.v, 0) > 0));

-- I10 a cancelled event has no live state left.
select 'I10 cancelled event live' as inv, e.id from events e
where e.status = 'cancelled' and (
      exists (select 1 from tickets t where t.event_id = e.id and t.status <> 'void')
   or exists (select 1 from orders o where o.event_id = e.id and o.status = 'pending')
   or exists (select 1 from ticket_types tt where tt.event_id = e.id and (tt.sold <> 0 or tt.held <> 0))
   or exists (select 1 from waitlist_entries w join ticket_types tt on tt.id = w.ticket_type_id where tt.event_id = e.id));

-- I11 a ticket voided by a refund points at its refund.
select 'I11 refund void without refund' as inv, id from tickets where void_reason = 'refund' and refund_id is null;

-- I12 nobody waits while stock sits on public sale (open window, published, not started).
select 'I12 waitlist with stock' as inv, tt.id, tt.quantity - tt.sold - tt.held as remaining
from ticket_types tt join events e on e.id = tt.event_id
where exists (select 1 from waitlist_entries w where w.ticket_type_id = tt.id)
  and tt.quantity - tt.sold - tt.held > 0 and e.status = 'published' and clock_timestamp() < e.starts_at
  and (tt.sales_start is null or clock_timestamp() >= tt.sales_start) and (tt.sales_end is null or clock_timestamp() < tt.sales_end);

-- I13 waitlist rows only on published events; promoted orders are exactly one ticket.
select 'I13 waitlist on closed event' as inv, w.id, e.status from waitlist_entries w
join ticket_types tt on tt.id = w.ticket_type_id join events e on e.id = tt.event_id where e.status <> 'published';
select 'I13 promoted order not single' as inv, o.id from orders o
where o.source = 'waitlist' and coalesce((select sum(quantity) from order_items where order_id = o.id), 0) <> 1;

-- I14 team tree is consistent: path ends with the team, its parent precedes it, depth <= 5.
select 'I14 team path' as inv, t.id from teams t left join teams p on p.id = t.parent_team_id
where t.path[cardinality(t.path)] <> t.id or cardinality(t.path) > 5
   or (t.parent_team_id is not null and (p.id is null or p.org_id <> t.org_id or t.path[1:cardinality(t.path) - 1] <> p.path));

-- I15 every team membership is backed by an org membership; I16 an event's team is in the event's org.
select 'I15 team member not in org' as inv, tm.team_id, tm.user_id from team_memberships tm
left join memberships m on m.org_id = tm.org_id and m.user_id = tm.user_id where m.user_id is null;
select 'I16 event team other org' as inv, e.id from events e join teams t on t.id = e.team_id where t.org_id <> e.org_id;
