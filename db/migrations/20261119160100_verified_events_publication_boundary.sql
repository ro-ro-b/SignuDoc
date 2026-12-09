-- Capture prior releases using the same database snapshot that activates a subscription.
create table dual_completion_prior (
 subscription_id uuid not null references dual_completion_subscriptions(id) on delete cascade,
 envelope_id text not null,
 primary key(subscription_id,envelope_id)
);
insert into dual_completion_prior(subscription_id,envelope_id)
select s.id,a.envelope_id from dual_completion_subscriptions s
join dual_tenant_agreements a on a.workspace_id=s.workspace_id
where s.active_at is not null and a.completion_released_at <= s.active_at;
