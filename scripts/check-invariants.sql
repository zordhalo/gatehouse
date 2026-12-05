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

-- I5 unpaid orders own no tickets; paid orders own one ticket per unit bought.
select 'I5 ticket count' as inv, o.id, o.status, coalesce(k.n, 0) as tickets, i.units
from orders o
join (select order_id, sum(quantity) units from order_items group by 1) i on i.order_id = o.id
left join (select order_id, count(*) n from tickets group by 1) k on k.order_id = o.id
where (o.paid_at is null and coalesce(k.n, 0) <> 0) or (o.paid_at is not null and coalesce(k.n, 0) <> i.units);

-- I6 the sweeper keeps up: nothing pending more than 5 s past its hold.
select 'I6 stale hold' as inv, id, expires_at from orders
where status = 'pending' and expires_at < clock_timestamp() - interval '5 seconds';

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

-- ===== Addendum B: money (replaces the old I4, I7, I8; research 01 §5) =====
-- I4 priced paid orders have exactly one payment row of total_cents (fee/tax parts match); free ones have none.
select 'I4 payment ledger' as inv, o.id, o.total_cents, count(l.*) as rows, sum(l.amount_cents) as amount
from orders o left join ledger l on l.order_id = o.id and l.type = 'payment'
where o.paid_at is not null
group by o.id, o.total_cents, o.fees_cents, o.tax_cents
having (o.total_cents > 0 and (count(l.*) <> 1 or sum(l.amount_cents) <> o.total_cents
                               or sum(l.fee_cents) <> o.fees_cents or sum(l.tax_cents) <> o.tax_cents))
    or (o.total_cents = 0 and count(l.*) <> 0);

-- I4b order parts equal the sum of its tickets (paid orders), and total = subtotal - discount + fees + tax.
select 'I4b order vs tickets' as inv, o.id
from orders o join (select order_id, sum(price_cents) sub, sum(price_cents - price_paid_cents) disc, sum(fee_cents) fee, sum(tax_cents) tax
                      from tickets where order_id is not null group by 1) k on k.order_id = o.id
where o.paid_at is not null and (o.subtotal_cents <> k.sub or o.discount_cents <> k.disc or o.fees_cents <> k.fee or o.tax_cents <> k.tax
                                 or o.total_cents <> o.subtotal_cents - o.discount_cents + o.fees_cents + o.tax_cents);

-- I4c gross per org = sum(total_cents) of every order that was ever paid.
select 'I4c gross vs orders' as inv, coalesce(l.org_id, o.org_id) as org_id, l.g as ledger_gross, o.g as orders_total
from (select org_id, sum(amount_cents) g from ledger where type = 'payment' group by 1) l
full join (select org_id, sum(total_cents) g from orders where paid_at is not null and total_cents > 0 group by 1) o on o.org_id = l.org_id
where coalesce(l.g, 0) <> coalesce(o.g, 0);

-- I7 refunded per org = sum(refunded_cents) of void tickets (every void ticket, any order kind).
select 'I7 refunded vs void' as inv, coalesce(l.org_id, t.org_id) as org_id, coalesce(l.r, 0) as ledger_refunds, coalesce(t.r, 0) as void_ticket_cents
from (select org_id, sum(amount_cents) r from ledger where type = 'refund' group by 1) l
full join (select e.org_id, sum(t.refunded_cents) r from tickets t join events e on e.id = t.event_id where t.status = 'void' group by 1) t on t.org_id = l.org_id
where coalesce(l.r, 0) <> coalesce(t.r, 0);

-- I8 every refund of a priced order has exactly its ledger entry (amount, fee, tax parts) and equals the sum of its tickets' refunded_cents.
select 'I8 refund ledger' as inv, r.id, r.amount_cents from refunds r join orders o on o.id = r.order_id
where o.total_cents > 0 and (select count(*) from ledger l where l.refund_id = r.id and l.amount_cents = r.amount_cents) <> 1;
select 'I8 refund vs tickets' as inv, r.id, r.amount_cents, coalesce(k.s, 0) as tickets_refunded
from refunds r left join (select refund_id, sum(refunded_cents) s from tickets where refund_id is not null group by 1) k on k.refund_id = r.id
where r.amount_cents <> coalesce(k.s, 0);
select 'I8 over-refunded' as inv, order_id, sum(amount_cents) filter (where type = 'refund') as refunded      -- unchanged
from ledger group by order_id
having coalesce(sum(amount_cents) filter (where type = 'refund'), 0) > coalesce(sum(amount_cents) filter (where type = 'payment'), 0);

-- I17 ledger fee/tax parts equal what the tickets say (fees not returned by cancel; tax of non-void tickets), and
--     net = non-void price_paid + fees + tax, per org.
select 'I17 fees/tax vs tickets' as inv, l.org_id, l.fees, t.fees as ticket_fees, l.tax, t.tax as ticket_tax
from (select org_id,
             sum(fee_cents) filter (where type = 'payment') - coalesce(sum(fee_cents) filter (where type = 'refund'), 0) as fees,
             sum(tax_cents) filter (where type = 'payment') - coalesce(sum(tax_cents) filter (where type = 'refund'), 0) as tax
        from ledger group by 1) l
join (select o.org_id,
             coalesce(sum(t.fee_cents) filter (where not (t.status = 'void' and t.void_reason = 'event_cancelled')), 0) as fees,
             coalesce(sum(t.tax_cents) filter (where t.status <> 'void'), 0) as tax
        from tickets t join orders o on o.id = t.order_id where o.paid_at is not null and o.total_cents > 0 group by 1) t on t.org_id = l.org_id
where l.fees <> t.fees or l.tax <> t.tax;

-- ===== Addendum B: seats (research 03, renumbered I20..I23) =====
-- I20 seat counts equal the counters, and quantity equals the seat count, for seated types.
select 'I20 seat counters' as inv, t.id, t.quantity, t.sold, t.held, c.n, c.s, c.h
from ticket_types t join (select ticket_type_id, count(*) n, count(*) filter (where status='sold') s, count(*) filter (where status='held') h
                            from seats group by 1) c on c.ticket_type_id = t.id
where t.quantity <> c.n or t.sold <> c.s or t.held <> c.h;
select 'I20 seated without seats' as inv, t.id from ticket_types t where t.seated and not exists (select 1 from seats s where s.ticket_type_id = t.id);
-- I21 a held seat belongs to a pending order.
select 'I21 held seat' as inv, s.id, s.order_id from seats s left join orders o on o.id = s.order_id
where s.status = 'held' and o.status is distinct from 'pending';
-- I22 a sold seat has exactly one live ticket; a live seated ticket sits on a sold seat; no seat on an unseated type's ticket.
select 'I22 sold seat tickets' as inv, s.id, (select count(*) from tickets t where t.seat_id = s.id and t.status <> 'void') as live
from seats s where s.status = 'sold' and (select count(*) from tickets t where t.seat_id = s.id and t.status <> 'void') <> 1;
select 'I22 live ticket seat not sold' as inv, t.id, s.status from tickets t join seats s on s.id = t.seat_id where t.status <> 'void' and s.status <> 'sold';
select 'I22 seat on unseated' as inv, t.id from tickets t join ticket_types tt on tt.id = t.ticket_type_id where t.seat_id is not null and not tt.seated;
-- I23 every purchased ticket of a seated type has a seat (imports are rejected for seated types).
select 'I23 seated ticket without seat' as inv, t.id from tickets t join ticket_types tt on tt.id = t.ticket_type_id where tt.seated and t.seat_id is null;

-- I24 a promo code's redemption counter equals its live orders (pending, paid, partially_refunded, refunded).
select 'I24 promo counter' as inv, p.id, p.redemptions,
  (select count(*) from orders o where o.promo_code_id = p.id and o.status in ('pending','paid','partially_refunded','refunded')) as live
from promo_codes p
where p.redemptions <> (select count(*) from orders o where o.promo_code_id = p.id and o.status in ('pending','paid','partially_refunded','refunded'));
