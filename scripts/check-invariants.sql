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
